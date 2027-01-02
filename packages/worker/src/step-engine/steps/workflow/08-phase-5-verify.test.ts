import { silentAppFailure } from '../../../../test/support/silent-app.js';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

const {
  ensureAppServing,
  withDdevProgress,
  ddevExec,
  ddevRunnerLife,
  runnerHandleForTask,
  ensureDdevPlaywrightBrowsers,
  killStalePlaywrightRuns,
  recordLedgerEntry,
  collectChangedLineMap,
  runStepCommandInSandbox,
} = vi.hoisted(() => ({
  ensureAppServing: vi.fn(),
  withDdevProgress: vi.fn(
    <T>(_ctx: unknown, _label: string, run: (onLine: (l: string) => void) => T) => run(() => {}),
  ),
  ddevExec: vi.fn(),
  ddevRunnerLife: vi.fn(async (): Promise<RunnerLife> => ({ state: 'up', startedAt: 'T0' })),
  runnerHandleForTask: vi.fn(),
  ensureDdevPlaywrightBrowsers: vi.fn(),
  killStalePlaywrightRuns: vi.fn(),
  recordLedgerEntry: vi.fn(),
  collectChangedLineMap: vi.fn(),
  runStepCommandInSandbox: vi.fn(),
}));

// withDdevProgress must be a real passthrough, not a stub: runSlot wraps every check in it,
// so a mock that omits it makes the module throw the moment a test reaches a slot.
vi.mock('./_app-runtime.js', async (original) => ({
  ...(await original<typeof import('./_app-runtime.js')>()),
  ensureAppServing,
  withDdevProgress,
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  runnerHandleForTask,
  ddevExec,
  ddevRunnerLife,
}));
vi.mock('../../../sandbox/ddev-playwright.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-playwright.js')>()),
  ensureDdevPlaywrightBrowsers,
  killStalePlaywrightRuns,
}));
vi.mock('../../task-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../task-ledger.js')>()),
  recordLedgerEntry,
}));
vi.mock('./_validation-snapshot.js', async (original) => ({
  ...(await original<typeof import('./_validation-snapshot.js')>()),
  readValidationSnapshot: vi.fn(async () => ({})),
}));
import { readValidationSnapshot } from './_validation-snapshot.js';

vi.mock('../../../sandbox/step-command.js', () => ({ runStepCommandInSandbox }));
vi.mock('./_impl-changes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_impl-changes.js')>()),
  collectChangedLineMap,
}));

import { ConfigUnavailableError } from '@haive/shared';
import { RuntimeAdmissionDeferredError } from '../../../sandbox/runtime-wait.js';
import * as activity from '../../../sandbox/runner-activity.js';
import * as appRunner from '../../../sandbox/app-runner.js';
import {
  RunnerAbsentError,
  RunnerCollisionError,
  RunnerProbeError,
} from '../../../sandbox/runner-probe.js';
import type { ChangedFileLines, ChangedLineMap } from './_impl-changes.js';
import type { RunnerLife } from '../../../sandbox/ddev-runner.js';
import { AdvisedStepError, TaskCancelledError, type StepContext } from '../../step-definition.js';
import { SANDBOX_WORKDIR } from '../../../sandbox/sandbox-runner.js';
import { rethrowRelaunchFailure } from '../../../sandbox/app-relaunch-error.js';
import { ddevGuardFailure } from '../../../sandbox/ddev-build-guard.js';
import { DDEV_CONFIG_YAML_PREFIX } from '../../../sandbox/ddev-config-yaml-guard.js';
import {
  buildUnverifiedNote,
  buildVerifyDegradedNote,
  declinedConfigsSentence,
  buildVerifyCommand,
  buildDeclaredCommand,
  ddevSlot,
  resolveSlots,
  parseRuntimeSmokeOutput,
  phase5VerifyStep,
  runRuntimeSmoke,
} from './08-phase-5-verify.js';

const smokeCtx = {
  logger: { info: vi.fn(), warn: vi.fn() },
} as never;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('buildVerifyCommand', () => {
  it('builds host pm-script commands outside ddev', () => {
    expect(buildVerifyCommand({ runner: 'pm', pm: 'pnpm', script: 'test' }, false)).toEqual({
      kind: 'host',
      label: 'pnpm run test',
      argv: ['pnpm', 'run', 'test'],
    });
  });

  it('routes pm scripts through ddev exec when ddevMode', () => {
    expect(buildVerifyCommand({ runner: 'pm', pm: 'pnpm', script: 'test' }, true)).toEqual({
      kind: 'ddev',
      label: 'ddev exec pnpm run test',
      argv: [
        'exec',
        'sh',
        '-c',
        `'command -v "\\$1" >/dev/null 2>&1 || exit 199; exec "\\$@"'`,
        'sh',
        'pnpm',
        'run',
        'test',
      ],
    });
    expect(buildVerifyCommand({ runner: 'pm', pm: 'yarn', script: 'test' }, true)!.argv).toContain(
      'yarn',
    );
    expect(buildVerifyCommand({ runner: 'pm', pm: 'npm', script: 'test' }, true)!.argv).toEqual([
      'exec',
      'npm',
      'run',
      'test',
    ]);
  });

  it('builds host and guarded DDEV commands for a bun script', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'verify-bun-'));
    try {
      await writeFile(
        path.join(workspace, 'package.json'),
        JSON.stringify({ scripts: { test: 'x' } }),
      );
      await writeFile(path.join(workspace, 'bun.lock'), '');

      expect((await resolveSlots(workspace, false)).test).toEqual({
        kind: 'host',
        label: 'bun run test',
        argv: ['bun', 'run', 'test'],
      });
      expect((await resolveSlots(workspace, true)).test).toEqual({
        kind: 'ddev',
        label: 'ddev exec bun run test',
        argv: [
          'exec',
          'sh',
          '-c',
          `'command -v "\\$1" >/dev/null 2>&1 || exit 199; exec "\\$@"'`,
          'sh',
          'bun',
          'run',
          'test',
        ],
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('returns null for pm runner without a package manager or script', () => {
    expect(buildVerifyCommand({ runner: 'pm', pm: 'none', script: 'test' }, false)).toBeNull();
    expect(buildVerifyCommand({ runner: 'pm', pm: 'pnpm' }, false)).toBeNull();
  });

  it('routes composer scripts through ddev when ddevMode, else host', () => {
    expect(buildVerifyCommand({ runner: 'composer', script: 'phpcs' }, true)).toEqual({
      kind: 'ddev',
      label: 'ddev composer phpcs',
      argv: ['composer', 'phpcs'],
    });
    expect(buildVerifyCommand({ runner: 'composer', script: 'test' }, false)).toEqual({
      kind: 'host',
      label: 'composer test',
      argv: ['composer', 'test'],
    });
  });

  it('builds phpunit / phpcs / phpstan / pytest binaries, ddev vs host', () => {
    expect(buildVerifyCommand({ runner: 'phpunit' }, true)).toEqual({
      kind: 'ddev',
      label: 'ddev exec vendor/bin/phpunit',
      argv: ['exec', 'vendor/bin/phpunit'],
    });
    expect(buildVerifyCommand({ runner: 'phpcs' }, false)).toEqual({
      kind: 'host',
      label: 'vendor/bin/phpcs',
      argv: ['vendor/bin/phpcs'],
    });
    expect(buildVerifyCommand({ runner: 'phpstan' }, true)).toEqual({
      kind: 'ddev',
      label: 'ddev exec vendor/bin/phpstan analyse',
      argv: ['exec', 'vendor/bin/phpstan', 'analyse'],
    });
    expect(buildVerifyCommand({ runner: 'pytest' }, false)).toEqual({
      kind: 'host',
      label: 'pytest',
      argv: ['pytest'],
    });
  });
});

describe('parseRuntimeSmokeOutput', () => {
  it('passes a clean 200 response', () => {
    const r = parseRuntimeSmokeOutput(
      'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html><body>Welcome</body></html>',
    );
    expect(r).toEqual({
      ran: true,
      passed: true,
      httpStatus: 200,
      errorExcerpt: expect.any(String),
    });
  });

  it('fails a 200 page that renders a DB-connection error in the body', () => {
    const raw = [
      'HTTP/1.1 200 OK',
      'Content-Type: text/html',
      '',
      'An Error Has Occured',
      'There has been a problem found while trying to connect to a database. Connection was refused.',
      'File = /var/www/html/database.php  Line = 72',
      'Extra Message = No such file or directory',
    ].join('\n');
    const r = parseRuntimeSmokeOutput(raw);
    expect(r.ran).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.httpStatus).toBe(200);
    expect(r.errorExcerpt).toContain('Connection was refused');
  });

  it('fails on a 5xx status even with a clean body', () => {
    expect(
      parseRuntimeSmokeOutput('HTTP/1.1 503 Service Unavailable\r\n\r\nupstream down').passed,
    ).toBe(false);
  });

  it.each([400, 401, 403, 404, 429, 499])('reports a clean HTTP %i as uncertain', (status) => {
    expect(parseRuntimeSmokeOutput(`HTTP/1.1 ${status}\r\n\r\nAccess denied`)).toEqual({
      ran: true,
      passed: null,
      httpStatus: status,
      errorExcerpt: expect.stringContaining('Access denied'),
    });
  });

  it('keeps a runtime-error signature on a 4xx response as a failure', () => {
    expect(parseRuntimeSmokeOutput('HTTP/1.1 403 Forbidden\n\nFatal error: SQLSTATE').passed).toBe(
      false,
    );
  });

  it('reports a tail-marked 4xx as uncertain after the header was truncated', () => {
    expect(parseRuntimeSmokeOutput('Login required HAIVE_HTTP_CODE=403')).toMatchObject({
      passed: null,
      httpStatus: 403,
      errorExcerpt: 'Login required',
    });
  });

  it('fails on a PHP fatal error in the body', () => {
    const r = parseRuntimeSmokeOutput(
      'HTTP/1.1 200 OK\n\nFatal error: Uncaught Error: Call to undefined function mysql_pconnect()',
    );
    expect(r.passed).toBe(false);
  });

  it('uses the final status code across a redirect chain', () => {
    const raw = 'HTTP/1.1 301 Moved Permanently\r\nLocation: /x\r\n\r\nHTTP/1.1 200 OK\r\n\r\nok';
    const r = parseRuntimeSmokeOutput(raw);
    expect(r.httpStatus).toBe(200);
    expect(r.passed).toBe(true);
  });

  it('reports ran:false when the probe binary is missing', () => {
    const r = parseRuntimeSmokeOutput('bash: curl: command not found');
    expect(r.ran).toBe(false);
    expect(r.passed).toBe(false);
    expect(r.httpStatus).toBeNull();
  });

  it('fails when curl ran but got no HTTP response (app down)', () => {
    const r = parseRuntimeSmokeOutput(
      'curl: (7) Failed to connect to 127.0.0.1 port 80: Connection refused',
    );
    expect(r.ran).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.httpStatus).toBeNull();
  });

  // Regression: a large response body pushes the head `HTTP/… NNN` status line out of
  // ddevExec's 8000-char tail-slice, leaving only body. The `-w` marker (appended after
  // the body) must still yield the status — otherwise it reads as a false "no response".
  it.each(['000', '0'])('fails a curl probe that returned status %s', (code) => {
    const raw = "curl: (7) Couldn't connect to server\nHAIVE_HTTP_CODE=" + code;
    expect(parseRuntimeSmokeOutput(raw)).toEqual({
      ran: true,
      passed: false,
      httpStatus: null,
      errorExcerpt: "curl: (7) Couldn't connect to server",
    });
  });

  it('reads the status from the tail marker when the head status line was truncated', () => {
    const bodyOnly = '<html><body>Installer step 1</body></html>HAIVE_HTTP_CODE=200';
    const r = parseRuntimeSmokeOutput(bodyOnly);
    expect(r.ran).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.httpStatus).toBe(200);
    // The sentinel must not leak into the human-facing excerpt.
    expect(r.errorExcerpt).not.toContain('HAIVE_HTTP_CODE');
    expect(r.errorExcerpt).toContain('</html>');
  });

  it('still fails when the truncated body carries a fatal even with a 200 marker', () => {
    const r = parseRuntimeSmokeOutput(
      'Fatal error: Uncaught Error: Call to undefined function foo()\nHAIVE_HTTP_CODE=200',
    );
    expect(r.passed).toBe(false);
    expect(r.httpStatus).toBe(200);
  });

  it('prefers the marker over a stale head status line', () => {
    const raw =
      'HTTP/1.1 500 Internal Server Error\r\n\r\n<html>retry ok</html>HAIVE_HTTP_CODE=200';
    const r = parseRuntimeSmokeOutput(raw);
    expect(r.httpStatus).toBe(200);
    expect(r.passed).toBe(true);
  });
});

describe('runRuntimeSmoke', () => {
  it('fails a DDEV boot error instead of recording it as a non-blocking smoke miss', async () => {
    ensureAppServing.mockRejectedValueOnce(
      new Error('ddev start failed: version constraint is incompatible'),
    );

    await expect(runRuntimeSmoke(smokeCtx, { failOnDdevBootError: true })).rejects.toThrow(
      'DDEV environment could not start for runtime verification: ddev start failed',
    );
  });

  it('counts a thrown relaunch as a failed smoke, keeping the safe reason', async () => {
    ensureAppServing.mockImplementationOnce(async () =>
      rethrowRelaunchFailure(new Error('open /repos/u/r/app.js failed'), '/repos/u/r'),
    );
    await expect(runRuntimeSmoke(smokeCtx)).resolves.toMatchObject({
      ran: true,
      passed: false,
      httpStatus: null,
      errorExcerpt: 'open app.js failed',
    });
  });

  it.each(['host', 'none'])('leaves a %s runtime unprobed', async (mode) => {
    ensureAppServing.mockResolvedValueOnce({
      mode,
      url: mode === 'host' ? 'http://localhost' : null,
    });
    await expect(runRuntimeSmoke(smokeCtx)).resolves.toMatchObject({ ran: false });
  });

  // The step runner recognizes a Stop by its class alone.
  describe('without failOnDdevBootError, a Stop during the boot', () => {
    const smoke = () => runRuntimeSmoke(smokeCtx, { failOnDdevBootError: false });
    const rejection = (run: () => Promise<unknown>) =>
      run().then(
        () => null,
        (e: unknown) => e,
      );

    it('stays a cancel, whatever message it carries', async () => {
      const cancel = new TaskCancelledError('stopped from the task page');
      ensureAppServing.mockRejectedValueOnce(cancel);

      const err = await rejection(smoke);

      expect(ensureAppServing, 'the smoke never reached the runtime ensure').toHaveBeenCalledTimes(
        1,
      );
      expect(err, 'the cancel was recorded as a smoke that could not run').not.toBeNull();
      expect(err, 'the cancel was replaced by another error').toBe(cancel);
    });

    it('records a boot error that only says the task was cancelled as unverified', async () => {
      ensureAppServing.mockRejectedValueOnce(new Error('task cancelled'));

      await expect(smoke()).resolves.toEqual({
        ran: true,
        passed: null,
        httpStatus: null,
        url: null,
        errorExcerpt: expect.stringMatching(/not verified/i),
      });
    });
  });
});

describe('phase5VerifyStep.fixLoopOnError', () => {
  const route = (msg: string) => (phase5VerifyStep.fixLoopOnError as (m: string) => boolean)(msg);

  it('routes an agent-authored .ddev defect back to implementation THROUGH the wrapper', () => {
    // runRuntimeSmoke wraps the boot error in its own sentence, so the classifier only
    // still fires because it matches on a substring. That is the property under test.
    expect(
      route(
        'DDEV environment could not start for runtime verification: DDEV cannot start: ' +
          'DDEV config is not valid YAML: .ddev/config.yaml cannot be parsed — Nested ' +
          'mappings are not allowed in compact mappings at line 14, column 13.',
      ),
    ).toBe(true);
  });

  it('leaves a host-level boot failure on the hard-fail path', () => {
    expect(
      route(
        'DDEV environment could not start for runtime verification: ddev start failed: ' +
          "your DDEV version 'v1.25.3' doesn't meet the constraint '= v1.24.8'",
      ),
    ).toBe(false);
  });
});

describe('phase5VerifyStep.fixLoop.evaluate', () => {
  const skipped = { ran: false, passed: false, command: null, output: 'skipped' };
  const failedLint = (over: Record<string, unknown>) => ({
    ran: true,
    passed: false,
    command: 'vendor/bin/phpcs',
    output: '',
    ...over,
  });
  const diagnosisFor = (lint: unknown) =>
    phase5VerifyStep.fixLoop!.evaluate({
      test: skipped,
      lint,
      typecheck: skipped,
      passed: false,
      runtimeSmoke: null,
    } as never);

  it('gives an output stored without a scope the diagnosis it always had: its last 2000 characters', () => {
    const output = `${'a'.repeat(1500)}${'b'.repeat(2000)}`;

    expect(diagnosisFor(failedLint({ output }))).toEqual({
      blocking: true,
      diagnosis: `### lint failed (\`vendor/bin/phpcs\`)\n${'b'.repeat(2000)}`,
    });
  });

  it('hands a scoped failure over whole, since its list is already bounded and cut at whole lines', () => {
    const output = ['src/a.php:3: [ERROR] m (S.A)', 'x'.repeat(2500)].join('\n');

    expect(
      diagnosisFor(failedLint({ output, scope: { blocking: 2, preExisting: 4 } }))?.diagnosis,
    ).toBe(`### lint failed (\`vendor/bin/phpcs\`)\n${output}`);
  });
});

describe('buildUnverifiedNote', () => {
  const cmd = { kind: 'host' as const, label: 'pnpm run test', argv: ['pnpm', 'run', 'test'] };
  const ran = { ran: true, passed: true, command: 'pnpm run test', output: '' };
  const skipped = { ran: false, passed: false, command: null, output: 'skipped' };

  // `passed` is "nothing that ran failed", so three skipped slots produce the same true a
  // fully green run produces — and gate 2 reads that as allPassed.
  it('names the slots that had no runner at all', () => {
    const note = buildUnverifiedNote(
      { test: null, lint: null, typecheck: null },
      { test: skipped, lint: skipped, typecheck: skipped },
    );
    expect(note).toContain('No verification check ran this pass');
    expect(note).toContain('test, lint, typecheck');
    expect(note).toContain('subdirectory');
    expect(note).not.toContain('not selected');
  });

  // "no runner exists" and "you unticked it" are different facts; only the first is nobody's
  // decision, so the note keeps them apart.
  it('separates undetected slots from unticked ones', () => {
    const note = buildUnverifiedNote(
      { test: cmd, lint: null, typecheck: null },
      { test: skipped, lint: skipped, typecheck: skipped },
    );
    expect(note).toContain('lint, typecheck');
    expect(note).toContain('Detected but not selected for this pass: test');
  });

  // detect_output is persisted and replayed: a payload with no declinedConfigs must keep
  // rendering exactly what it rendered before the field existed.
  it('renders the exact text, with the Tooling page hint, when no config was declined', () => {
    const note = buildUnverifiedNote(
      { test: cmd, lint: null, typecheck: null },
      { test: skipped, lint: skipped, typecheck: skipped },
    );
    expect(note).toBe(
      'No verification check ran this pass, so this step passing means nothing was checked — not that everything passed.\n\n' +
        "No runner was detected in this workspace for: lint, typecheck. Only the workspace ROOT is searched for a package.json / composer.json script or a phpunit / pytest / phpcs / phpstan config, so a project whose tooling lives in a subdirectory reports none. Declare commands on the repository's Tooling page.\n\n" +
        'Detected but not selected for this pass: test.',
    );
    expect(
      buildUnverifiedNote(
        { test: cmd, lint: null, typecheck: null },
        { test: skipped, lint: skipped, typecheck: skipped },
        [],
      ),
    ).toBe(note);
  });

  it('names what was searched and the configs it declined', () => {
    const note = buildUnverifiedNote(
      { test: null, lint: null, typecheck: null },
      { test: skipped, lint: skipped, typecheck: skipped },
      ['core/package.json (Drupal core)', 'core/phpunit.xml.dist (Drupal core)'],
    );
    expect(note).toContain('the repository root');
    expect(note).toContain(
      '`core/package.json (Drupal core)`, `core/phpunit.xml.dist (Drupal core)`',
    );
    expect(note).toContain("only the project's own root tooling");
  });

  it('says nothing once any check actually ran', () => {
    expect(
      buildUnverifiedNote(
        { test: cmd, lint: null, typecheck: null },
        { test: ran, lint: skipped, typecheck: skipped },
      ),
    ).toBe('');
  });

  // A check that ran and FAILED is a failure, not an absence — it has its own route (fixLoop)
  // and must not also be reported as unverified.
  it('counts a php lint that ran as a check that ran', () => {
    expect(
      buildUnverifiedNote(
        { test: null, lint: cmd, typecheck: null, phpLint: cmd },
        { test: skipped, lint: skipped, typecheck: skipped, phpLint: ran },
      ),
    ).toBe('');
  });

  it('names a php lint that was detected but not selected', () => {
    const note = buildUnverifiedNote(
      { test: null, lint: cmd, typecheck: null, phpLint: cmd },
      { test: skipped, lint: skipped, typecheck: skipped, phpLint: skipped },
    );
    expect(note).toContain('Detected but not selected for this pass: lint, php lint');
  });

  it('says nothing when a check ran and failed', () => {
    expect(
      buildUnverifiedNote(
        { test: cmd, lint: null, typecheck: null },
        { test: { ...ran, passed: false }, lint: skipped, typecheck: skipped },
      ),
    ).toBe('');
  });

  // A slot that was selected and could not run carries a note saying why, and "not selected"
  // beside it would contradict that note.
  it('does not call a slot that was selected but could not run unticked', () => {
    const notRun = {
      ran: false,
      passed: false,
      command: 'vendor/bin/phpcs',
      output: 'vendor/bin/phpcs not found — lint not run',
      note: 'vendor/bin/phpcs not found — lint not run',
    };
    const note = buildUnverifiedNote(
      { test: null, lint: cmd, typecheck: null },
      { test: skipped, lint: notRun, typecheck: skipped },
    );
    expect(note).toContain('No runner was detected in this workspace for: test, typecheck');
    expect(note).not.toContain('not selected');
  });
});

// This step's fixLoop routes ANY failing check back to implementation, so an environment
// failure it cannot name burns a whole round on something no agent can repair — the same
// failure 08b's guard exists for.
describe('degraded note data is literal', () => {
  it('shows the repair command as code', () => {
    const note = buildVerifyDegradedNote({ reason: 'r', repair: 'fix __init__.py `now`' }, '');
    expect(note).toContain('Repair with: `` fix __init__.py `now` ``');
  });

  it('shows each declined config as code', () => {
    expect(declinedConfigsSentence(['a_b*c*/__init__.py', '<tok>`x'])).toContain(
      'not used: `a_b*c*/__init__.py`, ``<tok>`x``.',
    );
  });
});

describe('buildVerifyDegradedNote', () => {
  const blocker = {
    reason: 'the browser binaries are not installed',
    repair: 'npx playwright install --with-deps',
  };

  it('names the blocker and the repair, and says the suite is not green', () => {
    const note = buildVerifyDegradedNote(blocker, '');
    expect(note).toContain('the browser binaries are not installed');
    expect(note).toContain('npx playwright install --with-deps');
    expect(note).toContain('NOT known to be green');
  });

  it('joins both halves, blocker first — a blocker is itself a reason nothing ran', () => {
    const note = buildVerifyDegradedNote(blocker, 'No runner was detected for: lint.');
    expect(note.indexOf('could not be run')).toBeLessThan(note.indexOf('No runner was detected'));
    expect(note).toContain('No runner was detected for: lint.');
  });

  it('passes the unverified note through untouched when nothing is blocked', () => {
    expect(buildVerifyDegradedNote(null, 'No runner was detected for: test.')).toBe(
      'No runner was detected for: test.',
    );
  });

  it('is empty on the green path', () => {
    expect(buildVerifyDegradedNote(null, '')).toBe('');
  });

  it('ends with the lint note, which says the lint verdict is unscoped or the lint did not run', () => {
    expect(buildVerifyDegradedNote(null, '', 'lint verdict unscoped: project script')).toBe(
      'lint verdict unscoped: project script',
    );
    const note = buildVerifyDegradedNote(
      blocker,
      'No runner was detected for: test.',
      'vendor/bin/phpcs not found — lint not run',
    );
    expect(note.endsWith('vendor/bin/phpcs not found — lint not run')).toBe(true);
    expect(note.indexOf('No runner was detected')).toBeLessThan(
      note.indexOf('vendor/bin/phpcs not found'),
    );
  });
});

// The slots (test, lint, typecheck) exec into the task's DDEV runner. A runner gone since 01c reads
// as a failing check, which spends a fix round on "No such container", so the runtime is ensured first.
describe('phase5VerifyStep.apply', () => {
  const RAW = { container: 'haive-ddev-raw', projectDir: '/repos/u/r' };
  const ENSURED = { container: 'haive-ddev-ensured', projectDir: '/repos/u/r' };
  const DDEV_RUNTIME = { mode: 'ddev', url: 'http://r.ddev.site', handle: ENSURED };
  const PHPUNIT = buildVerifyCommand({ runner: 'phpunit' }, true)!;
  const PHPCS = buildVerifyCommand({ runner: 'phpcs' }, true)!;
  const PHPSTAN = buildVerifyCommand({ runner: 'phpstan' }, true)!;
  const HOST_CHECK = {
    kind: 'host' as const,
    label: 'node -e 0',
    argv: [process.execPath, '-e', '0'],
  };
  const UNAVAILABLE = 'DDEV runner unavailable — skipped';
  const applyCtx = {
    taskId: 'task-1',
    taskStepId: 'step-1',
    round: 0,
    db: {},
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as StepContext;
  const route = (msg: string) => (phase5VerifyStep.fixLoopOnError as (m: string) => boolean)(msg);

  const execFileP = promisify(execFile);
  /** The host directory the sandbox's workdir stands for in these tests. */
  let sandboxRoot = '';
  /** Runs the argv on this machine, in place of the sandbox: the workdir maps to `sandboxRoot`. */
  async function localSandbox(
    _ctx: unknown,
    o: { argv: string[]; cwdRel?: string; timeoutMs: number },
  ) {
    const [bin, ...rest] = o.argv.map((a) => a.split(SANDBOX_WORKDIR).join(sandboxRoot));
    try {
      const { stdout, stderr } = await execFileP(bin!, rest, {
        cwd: path.join(sandboxRoot, o.cwdRel ?? ''),
        timeout: o.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { ran: true as const, exitCode: 0, output: `${stdout}${stderr}` };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: unknown };
      if (e.code === 'ENOENT') {
        return { ran: false as const, note: `not run: ${bin} is not in the sandbox image` };
      }
      return {
        ran: true as const,
        exitCode: typeof e.code === 'number' ? e.code : 1,
        output: `${e.stdout ?? ''}${e.stderr ?? ''}`,
      };
    }
  }

  function runApply(
    detected: Record<string, unknown>,
    formValues: Record<string, boolean>,
    runtimeAdmitted = detected.ddevMode !== false,
  ) {
    sandboxRoot = (detected.workspacePath as string | undefined) ?? '/repos/u/r';
    return phase5VerifyStep.apply({ ...applyCtx, runtimeAdmitted }, {
      detected: {
        workspacePath: '/repos/u/r',
        ddevMode: true,
        testFramework: null,
        test: null,
        lint: null,
        typecheck: null,
        ...detected,
      },
      formValues,
      iteration: 0,
      previousIterations: [],
    } as never);
  }

  it.each([true, false])(
    'failure rerun spends one round only on a second failure (flaky=%s)',
    async (flaky) => {
      const red = {
        exitCode: 1,
        output:
          '=== short test summary info ===\nFAILED tests/test_total.py::test_total - assert 1 == 2\n=== 1 failed, 2 passed in 1s ===',
      };
      ddevExec
        .mockResolvedValueOnce(red)
        .mockResolvedValueOnce(flaky ? { exitCode: 0, output: '=== 1 passed in 0.1s ===' } : red);
      const out = await runApply(
        { test: buildVerifyCommand({ runner: 'pytest' }, true) },
        { runTest: true },
      );
      expect(slotExecs().map((c) => c[1])).toEqual([
        'exec pytest',
        'exec pytest tests/test_total.py::test_total',
      ]);
      expect(out).toMatchObject({
        passed: flaky,
        test: { passed: flaky },
        testReruns: [
          {
            classification: flaky ? 'flaky' : 'failed',
            durationMs: expect.any(Number),
            ids: ['tests/test_total.py::test_total'],
          },
        ],
      });
      const verdict = phase5VerifyStep.fixLoop!.evaluate(out);
      if (flaky) expect(verdict).toBeNull();
      else
        expect(verdict).toMatchObject({
          blocking: true,
          diagnosis: expect.stringContaining(red.output),
        });
    },
  );

  it('captures the 08 tree before the first run changes it', async () => {
    let golden = 'old';
    const snapshot = vi.mocked(readValidationSnapshot);
    snapshot.mockImplementation(async () => ({ golden }));
    try {
      ddevExec.mockImplementationOnce(async () => {
        golden = 'new';
        return {
          exitCode: 1,
          output: 'F 1 / 1 (100%)\n1) PriceTest::testPrice\nTests: 1, Assertions: 1, Failures: 1.',
        };
      });
      const out = await runApply({ test: PHPUNIT }, { runTest: true });
      expect(out).toMatchObject({
        passed: false,
        testReruns: [
          { classification: 'inconclusive', reason: expect.stringMatching(/tree changed/i) },
        ],
      });
      expect(slotExecs()).toHaveLength(1);
    } finally {
      snapshot.mockReset();
    }
  });

  it('forwards the 08 command so a declared bail flag blocks the rerun', async () => {
    ddevExec.mockResolvedValueOnce({
      exitCode: 1,
      output: ' RUN  v5.1.2 /ws\n FAIL  a.test.ts > pay\n Tests  1 failed (1)',
    });
    const out = await runApply(
      { test: buildDeclaredCommand('vitest run --bail', true) },
      { runTest: true },
    );
    expect(out).toMatchObject({
      passed: false,
      testReruns: [{ classification: 'inconclusive', reason: expect.stringMatching(/bail/i) }],
    });
    expect(slotExecs()).toHaveLength(1);
  });

  it('checks the installed Playwright version before an 08 filtered rerun', async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), 'verify-playwright-'));
    try {
      const dir = path.join(workspacePath, 'node_modules/playwright');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '1.44.0' }));
      runStepCommandInSandbox
        .mockResolvedValueOnce({
          ran: true,
          exitCode: 1,
          output: '  1 failed\n    login.spec.ts:1:1 › login',
        })
        .mockResolvedValueOnce({ ran: true, exitCode: 0, output: '  1 passed (1s)' });
      const test = buildDeclaredCommand('playwright test', false);
      const out = await runApply({ workspacePath, ddevMode: false, test }, { runTest: true });
      expect(out).toMatchObject({ passed: true, testReruns: [{ classification: 'flaky' }] });
      expect(runStepCommandInSandbox.mock.calls[1]?.[1].argv.at(-1)).toContain('--last-failed');
    } finally {
      await rm(workspacePath, { recursive: true, force: true });
    }
  });

  it('keeps a failed slot blocking when the tree cannot be verified', async () => {
    vi.mocked(readValidationSnapshot).mockResolvedValueOnce(null);
    ddevExec.mockResolvedValueOnce({
      exitCode: 1,
      output: '=== short test summary info ===\nFAILED a.py::test_a\n=== 1 failed in 1s ===',
    });
    const out = await runApply(
      { test: buildVerifyCommand({ runner: 'pytest' }, true) },
      { runTest: true },
    );
    expect(out).toMatchObject({
      passed: false,
      testReruns: [{ classification: 'inconclusive', reason: expect.stringMatching(/tree/i) }],
    });
    expect(slotExecs()).toHaveLength(1);
    expect(phase5VerifyStep.fixLoop!.evaluate(out)).toMatchObject({ blocking: true });
  });

  it.each([124, 143])(
    'refuses a timeout or signal exit %i even with a test summary',
    async (exitCode) => {
      ddevExec.mockResolvedValueOnce({
        exitCode,
        output: '=== short test summary info ===\nFAILED a.py::test_a\n=== 1 failed in 1s ===',
      });
      const out = await runApply(
        { test: buildVerifyCommand({ runner: 'pytest' }, true) },
        { runTest: true },
      );
      expect(out).toMatchObject({
        passed: false,
        testReruns: [{ classification: 'inconclusive', reason: expect.stringMatching(/exit/i) }],
      });
      expect(slotExecs()).toHaveLength(1);
    },
  );

  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'refuses a DDEV host interruption after the 08 summary (%j)',
    async (interruption) => {
      ddevExec.mockResolvedValueOnce({
        exitCode: 1,
        ...interruption,
        output: 'F 1 / 1 (100%)\n1) PriceTest::testPrice\nTests: 1, Assertions: 1, Failures: 1.',
      });
      const out = await runApply({ test: PHPUNIT }, { runTest: true });
      expect(out).toMatchObject({
        passed: false,
        testReruns: [
          { classification: 'inconclusive', reason: expect.stringMatching(/timed out|signal/i) },
        ],
      });
      expect(slotExecs()).toHaveLength(1);
    },
  );

  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'does not pass an 08 run that exits 0 after a DDEV host interruption (%j)',
    async (interruption) => {
      ddevExec.mockResolvedValueOnce({
        exitCode: 0,
        ...interruption,
        output: 'OK (1 test, 1 assertion)',
      });
      const out = await runApply({ test: PHPUNIT }, { runTest: true });
      expect(out).toMatchObject({ passed: false });
    },
  );

  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'does not call an 08 failure flaky when the rerun exits 0 after an interruption (%j)',
    async (interruption) => {
      ddevExec
        .mockResolvedValueOnce({
          exitCode: 1,
          output: 'F 1 / 1 (100%)\n1) PriceTest::testPrice\nTests: 1, Assertions: 1, Failures: 1.',
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          ...interruption,
          output: 'OK (1 test, 1 assertion)',
        });
      const out = await runApply({ test: PHPUNIT }, { runTest: true });
      expect(out).toMatchObject({ passed: false });
      expect(out.testReruns?.[0]?.classification).not.toBe('flaky');
    },
  );

  it('quotes the PHPUnit regex for a raw DDEV rerun in 08', async () => {
    ddevExec
      .mockResolvedValueOnce({
        exitCode: 1,
        output: 'F 1 / 1 (100%)\n1) PriceTest::testPrice\nTests: 1, Assertions: 1, Failures: 1.',
      })
      .mockResolvedValueOnce({ exitCode: 0, output: 'OK (1 test, 1 assertion)' });
    const out = await runApply(
      { test: buildVerifyCommand({ runner: 'phpunit' }, true) },
      { runTest: true },
    );
    expect(slotExecs()[1]?.[1]).toBe(
      "exec --raw -- 'vendor/bin/phpunit' '--filter' '/^(?:PriceTest::testPrice)$/'",
    );
    expect(out.passed).toBe(true);
  });

  it('failure rerun never treats output as shell syntax', async () => {
    ddevExec.mockResolvedValueOnce({
      exitCode: 1,
      output:
        '=== short test summary info ===\nFAILED tests/test_total.py::test_x[$(touch-bad)] - boom\n=== 1 failed in 1s ===',
    });
    const out = await runApply(
      { test: buildVerifyCommand({ runner: 'pytest' }, true) },
      { runTest: true },
    );
    expect(slotExecs()).toHaveLength(1);
    expect(out).toMatchObject({ passed: false, testReruns: [{ classification: 'not-rerun' }] });
  });

  it.each(['vitest run', 'vitest run && other'])(
    'failure rerun forwards only through a direct script (%s)',
    async (script) => {
      const workspacePath = await mkdtemp(path.join(tmpdir(), 'verify-filter-'));
      try {
        await writeFile(
          path.join(workspacePath, 'package.json'),
          JSON.stringify({ scripts: { test: script } }),
        );
        const test = (await resolveSlots(workspacePath, false)).test;
        runStepCommandInSandbox
          .mockResolvedValueOnce({
            ran: true,
            exitCode: 1,
            output: ' RUN  v5.1.2 /ws\n FAIL  a.test.ts > pay\n Tests  1 failed | 1 passed (2)',
          })
          .mockResolvedValueOnce({ ran: true, exitCode: 0, output: ' Tests  1 passed (1)' });
        const result = await runApply(
          { workspacePath, ddevMode: false, test, testFramework: 'playwright' },
          { runTest: true },
        );
        const direct = script === 'vitest run';
        expect(result.passed).toBe(direct);
        expect(runStepCommandInSandbox.mock.calls.map((c) => c[1].argv)).toEqual([
          ['npm', 'run', 'test'],
          ...(direct ? [['npm', 'run', 'test', '--', '--last-failed']] : []),
        ]);
      } finally {
        await rm(workspacePath, { recursive: true, force: true });
      }
    },
  );

  const slotExecs = () => ddevExec.mock.calls.filter((c) => !String(c[1]).includes('curl'));

  beforeEach(() => {
    runStepCommandInSandbox.mockReset().mockImplementation(localSandbox);
    runnerHandleForTask.mockReset().mockReturnValue(RAW);
    ensureAppServing.mockReset().mockResolvedValue(DDEV_RUNTIME);
    ddevExec
      .mockReset()
      .mockImplementation(async (_handle: unknown, args: string) =>
        args.includes('curl')
          ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
          : { exitCode: 0, output: 'ok' },
      );
    ensureDdevPlaywrightBrowsers
      .mockReset()
      .mockResolvedValue({ attempted: true, ok: true, note: null });
    killStalePlaywrightRuns.mockReset().mockResolvedValue(0);
    recordLedgerEntry.mockReset().mockResolvedValue(undefined);
    collectChangedLineMap.mockReset().mockResolvedValue(null);
  });

  it('runs no project check when app-runner acquisition defers', async () => {
    const refusal = new ConfigUnavailableError('get');
    ensureAppServing.mockImplementationOnce(async (_ctx, onAcquisitionError) =>
      onAcquisitionError(refusal),
    );
    runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
    await expect(
      runApply(
        {
          ddevMode: false,
          test: HOST_CHECK,
          lint: HOST_CHECK,
          phpLint: HOST_CHECK,
          typecheck: HOST_CHECK,
        },
        { runTest: true, runLint: true, runTypecheck: true },
        true,
      ),
    ).rejects.toBeInstanceOf(RuntimeAdmissionDeferredError);
    expect(runStepCommandInSandbox).not.toHaveBeenCalled();
    expect(recordLedgerEntry).not.toHaveBeenCalled();
  });

  it('keeps completed checks when the final app-runner smoke loses admission', async () => {
    ensureAppServing
      .mockResolvedValueOnce({ mode: 'app-runner', handle: {}, url: 'http://localhost' })
      .mockImplementationOnce(async (_ctx, onError) => onError(new ConfigUnavailableError('get')));
    runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
    const result = await runApply({ ddevMode: false, test: HOST_CHECK }, { runTest: true }, true);
    expect(result.test).toMatchObject({ ran: true, passed: true });
    expect(result.runtimeSmoke).toMatchObject({ ran: true, passed: null, httpStatus: null });
    expect(runStepCommandInSandbox).toHaveBeenCalledOnce();
    expect(ensureAppServing).toHaveBeenCalledTimes(2);
  });

  it('propagates a Stop while acquiring the app runner before checks', async () => {
    const cancel = new TaskCancelledError();
    ensureAppServing.mockRejectedValueOnce(cancel);
    await expect(
      runApply({ ddevMode: false, test: HOST_CHECK }, { runTest: true }, true),
    ).rejects.toBe(cancel);
    expect(runStepCommandInSandbox).not.toHaveBeenCalled();
  });

  it.each([
    new RunnerProbeError('app', new Error('private cause')),
    Object.assign(new Error('Command failed: runner start\nprivate output'), {
      cmd: 'runner start',
    }),
    // AppDidNotAnswerError and AppRelaunchError carry a line of app output in the message.
    new Error('The app did not answer after relaunch. private output'),
  ])(
    'warns with only the early app-runner error class when smoke succeeds (case %#)',
    async (failure) => {
      const warn = vi.mocked(applyCtx.logger.warn).mockClear();
      ensureAppServing.mockRejectedValueOnce(Object.assign(failure, { stderr: 'private output' }));
      runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
      const result = await runApply({ ddevMode: false, test: HOST_CHECK }, { runTest: true }, true);
      expect(result.test).toMatchObject({ ran: true, passed: true });
      expect(result.runtimeSmoke).toMatchObject({ ran: true, passed: true });
      expect(warn).toHaveBeenCalledWith(
        { errorClass: failure.constructor.name },
        expect.stringContaining('before verification'),
      );
    },
  );

  it('leaves an ordinary app-runner failure for the smoke after the checks', async () => {
    ensureAppServing.mockRejectedValue(new RunnerProbeError('app', new Error()));
    runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
    const result = await runApply({ ddevMode: false, test: HOST_CHECK }, { runTest: true }, true);
    expect(result.test).toMatchObject({ ran: true, passed: true });
    expect(result.runtimeSmoke).toMatchObject({ ran: true, passed: null, httpStatus: null });
    expect(recordLedgerEntry.mock.calls[0]![3].text).toContain('runtime smoke: not verified');
    expect(ensureAppServing).toHaveBeenCalledTimes(2);
    const check = runStepCommandInSandbox.mock.invocationCallOrder[0]!;
    expect(ensureAppServing.mock.invocationCallOrder[0]!).toBeLessThan(check);
    expect(ensureAppServing.mock.invocationCallOrder[1]!).toBeGreaterThan(check);
  });

  describe('in DDEV mode, ensures the runtime before a check execs into it', () => {
    it('ensures the runtime before the first slot exec', async () => {
      await runApply({ test: PHPUNIT }, { runTest: true });

      const ensureAt = ensureAppServing.mock.invocationCallOrder[0];
      const firstExecAt = ddevExec.mock.invocationCallOrder[0];
      expect(ensureAt, 'the runtime was never ensured').toBeDefined();
      expect(firstExecAt, 'no check exec ran').toBeDefined();
      expect(ensureAt!, 'the first exec ran before the runtime was ensured').toBeLessThan(
        firstExecAt!,
      );
    });

    it('runs every slot on the handle the ensure returned', async () => {
      await runApply(
        { test: PHPUNIT, lint: PHPCS, typecheck: PHPSTAN },
        { runTest: true, runLint: true, runTypecheck: true },
      );

      expect(slotExecs().map((c) => c[1])).toEqual([
        'exec vendor/bin/phpunit',
        'exec vendor/bin/phpcs',
        'exec vendor/bin/phpstan analyse',
      ]);
      expect(slotExecs().map((c) => c[0].container)).toEqual([
        ENSURED.container,
        ENSURED.container,
        ENSURED.container,
      ]);
    });

    it('hands the ensured handle to both playwright helpers', async () => {
      await runApply({ test: PHPUNIT, testFramework: 'playwright' }, { runTest: true });

      expect(ensureDdevPlaywrightBrowsers).toHaveBeenCalledTimes(1);
      expect(killStalePlaywrightRuns).toHaveBeenCalledTimes(1);
      expect(ensureDdevPlaywrightBrowsers.mock.calls[0]![0].container).toBe(ENSURED.container);
      expect(killStalePlaywrightRuns.mock.calls[0]![0].container).toBe(ENSURED.container);
    });

    it('provisions playwright only after the runtime is ensured', async () => {
      await runApply({ test: PHPUNIT, testFramework: 'playwright' }, { runTest: true });

      const ensureAt = ensureAppServing.mock.invocationCallOrder[0]!;
      expect(
        ensureDdevPlaywrightBrowsers.mock.invocationCallOrder[0]!,
        'the browsers were provisioned before the runtime was ensured',
      ).toBeGreaterThan(ensureAt);
      expect(
        killStalePlaywrightRuns.mock.invocationCallOrder[0]!,
        'stale runs were swept before the runtime was ensured',
      ).toBeGreaterThan(ensureAt);
    });

    it('fails the step at a boot failure, before any slot or helper execs', async () => {
      ensureAppServing.mockRejectedValueOnce(new Error('DDEV cannot start: boot failed'));

      await expect(
        runApply({ test: PHPUNIT, testFramework: 'playwright' }, { runTest: true }),
      ).rejects.toThrow(/boot failed/);

      expect(ddevExec, 'a slot ran against a runtime that never booted').not.toHaveBeenCalled();
      expect(ensureDdevPlaywrightBrowsers).not.toHaveBeenCalled();
      expect(killStalePlaywrightRuns).not.toHaveBeenCalled();
    });

    it('reports a slot as unavailable when the ensured runtime is not a ddev runner', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'none', url: null });

      const out = await runApply({ test: PHPUNIT }, { runTest: true });

      expect(out.test).toEqual({
        ran: false,
        passed: false,
        command: PHPUNIT.label,
        output: UNAVAILABLE,
        note: 'DDEV runner unavailable — test not run',
      });
      expect(
        ddevExec,
        'a slot exec went through a handle no ensure returned',
      ).not.toHaveBeenCalled();
    });

    it('re-resolves a persisted host package-script slot on DDEV instead of running it on the worker', () => {
      const persisted = {
        kind: 'host' as const,
        label: 'pnpm run test',
        argv: ['pnpm', 'run', 'test'],
      };
      expect(ddevSlot(persisted, true)).toEqual(
        buildVerifyCommand({ runner: 'pm', pm: 'pnpm', script: 'test' }, true),
      );
      expect(ddevSlot(persisted, false)).toBe(persisted);
    });

    it('re-resolves a persisted host bun slot on DDEV', () => {
      const persisted = {
        kind: 'host' as const,
        label: 'bun run test',
        argv: ['bun', 'run', 'test'],
      };
      expect(ddevSlot(persisted, true)).toMatchObject({
        kind: 'ddev',
        label: 'ddev exec bun run test',
        argv: expect.arrayContaining(['sh', '-c', 'bun', 'run', 'test']),
      });
    });

    it('reports a missing bun as not run, without the corepack hint', async () => {
      ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
        args.includes('curl')
          ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
          : { exitCode: 199, output: `${/pm-missing-[0-9a-f]+/.exec(args)?.[0]}\n` },
      );
      const persisted = {
        kind: 'host' as const,
        label: 'bun run test',
        argv: ['bun', 'run', 'test'],
      };

      const out = await runApply({ test: persisted }, { runTest: true });

      expect(out.test).toMatchObject({
        ran: false,
        note: 'bun is not available in the DDEV web container',
      });
    });

    describe('a pnpm or yarn script on DDEV', () => {
      const pmSlot = (pm: 'pnpm' | 'yarn' | 'npm') =>
        buildVerifyCommand({ runner: 'pm', pm, script: 'test' }, true)!;

      it.each(['pnpm', 'yarn'] as const)(
        'guards %s and reports a missing binary as not run',
        async (pm) => {
          ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
            args.includes('curl')
              ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
              : { exitCode: 199, output: `${/pm-missing-[0-9a-f]+/.exec(args)?.[0]}\n` },
          );

          const out = await runApply({ test: pmSlot(pm) }, { runTest: true });

          expect(out.test).toMatchObject({
            ran: false,
            passed: false,
            note: `${pm} is not available in the DDEV web container (set corepack_enable: true in .ddev/config.yaml)`,
          });
          expect(slotExecs()[0]![1]).toMatch(
            /^exec sh -c '.*pm-missing-[0-9a-f]{16}.*exit 199.*' sh \w+ run test$/,
          );
          expect(slotExecs()[0]![1]).toContain(` sh ${pm} run test`);
        },
      );

      it("reads a script's own exit 199 as a failure, not a missing tool", async () => {
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 199, output: 'the suite exited 199' },
        );

        const out = await runApply({ test: pmSlot('pnpm') }, { runTest: true });

        expect(out.test).toMatchObject({ ran: true, passed: false });
      });

      it('reports a slot whose runner vanished mid-run as not run', async () => {
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 137, output: 'killed' },
        );
        ddevRunnerLife.mockResolvedValueOnce({ state: 'up', startedAt: 'T0' });
        ddevRunnerLife.mockResolvedValueOnce({ state: 'gone' });

        const out = await runApply({ test: pmSlot('npm') }, { runTest: true });

        expect(out.test).toMatchObject({
          ran: false,
          passed: false,
          note: expect.stringContaining('the DDEV runner stopped during'),
        });
      });

      it('reports a slot whose runner was restarted mid-run as not run', async () => {
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 137, output: 'killed' },
        );
        ddevRunnerLife.mockResolvedValueOnce({ state: 'up', startedAt: 'T0' });
        ddevRunnerLife.mockResolvedValueOnce({ state: 'up', startedAt: 'T1' });

        const out = await runApply({ test: pmSlot('npm') }, { runTest: true });

        expect(out.test).toMatchObject({ ran: false, passed: false });
      });

      it('keeps the failure when Docker cannot say what became of the runner', async () => {
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 1, output: 'tests failed' },
        );
        ddevRunnerLife.mockResolvedValueOnce({ state: 'up', startedAt: 'T0' });
        ddevRunnerLife.mockResolvedValueOnce(null);

        const out = await runApply({ test: pmSlot('npm') }, { runTest: true });

        expect(out.test).toMatchObject({ ran: true, passed: false });
      });

      it('leaves npm unguarded and a real failure a failure', async () => {
        expect(pmSlot('npm').argv).toEqual(['exec', 'npm', 'run', 'test']);
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 1, output: 'tests failed' },
        );

        const out = await runApply({ test: pmSlot('pnpm') }, { runTest: true });

        expect(out.test).toMatchObject({ ran: true, passed: false });
      });
    });

    // A suite its environment stopped did run as selected; "not selected" would say otherwise.
    it('does not call a test suite its environment blocked "not selected"', async () => {
      ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
        args.includes('curl')
          ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
          : {
              exitCode: 1,
              output:
                "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1/chrome-linux/chrome",
            },
      );

      const out = await runApply(
        { test: PHPUNIT, testFramework: 'playwright' },
        { runTest: true, runLint: false, runTypecheck: false },
      );

      expect(out.test.ran).toBe(false);
      expect(out.degradedNote).toContain('NOT known to be green');
      expect(out.degradedNote).not.toContain('not selected');
    });

    describe('classifies the environment on the whole output, not on the stored excerpt', () => {
      const MARKER = "browserType.launch: Executable doesn't exist at /root/.cache/chrome";
      const failingRun = (markerFromEnd: number) => {
        const body = 'noise line\n'.repeat(900);
        const text = `FIRST\n${body}${MARKER}\n${'tail line\n'.repeat(markerFromEnd / 10)}Tests: 3 failed`;
        ddevExec.mockImplementation(async (_handle: unknown, args: string) =>
          args.includes('curl')
            ? { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' }
            : { exitCode: 1, output: text },
        );
        return text;
      };
      const run = () =>
        runApply(
          { test: PHPUNIT, testFramework: 'playwright' },
          { runTest: true, runLint: false, runTypecheck: false },
        );

      it('catches a marker the excerpt cut out of the middle', async () => {
        const text = failingRun(3000);
        const out = await run();

        expect(text.length).toBeGreaterThan(10_000);
        expect(out.test.output).not.toContain(MARKER);
        expect(out.test.output.length).toBeLessThanOrEqual(4000);
        expect(out.test.ran).toBe(false);
        expect(out.degradedNote).toContain('NOT known to be green');
        expect(JSON.stringify(out)).not.toContain('"raw"');
      });

      it('still catches a marker inside the stored tail', async () => {
        failingRun(200);
        const out = await run();

        expect(out.test.output).toContain(MARKER);
        expect(out.test.ran).toBe(false);
        expect(JSON.stringify(out)).not.toContain('"raw"');
      });
    });

    // The user ticked these slots; "not selected" would say the opposite of what happened.
    it('names every slot whose runner was unavailable in the card note, and calls none of them unselected', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'none', url: null });

      const out = await runApply(
        { test: PHPUNIT, lint: PHPCS, typecheck: PHPSTAN },
        { runTest: true, runLint: true, runTypecheck: true },
      );

      expect(out.degradedNote).toContain('No verification check ran this pass');
      for (const slot of ['test', 'lint', 'typecheck']) {
        expect(out.degradedNote).toContain(`DDEV runner unavailable — ${slot} not run`);
        expect(recordLedgerEntry.mock.calls[0]![3].text).toContain(
          `${slot}: DDEV runner unavailable — ${slot} not run`,
        );
      }
      expect(out.degradedNote).not.toContain('not selected');
    });
  });

  describe('what the earlier ensure leaves as it was', () => {
    // The checks can run for minutes, and a runner reclaimed or recreated meanwhile must not leave
    // the smoke probing the handle from before them: gate 2 reads a failed smoke as a reject.
    it('ensures again right before the smoke, which probes the runner as it is then', async () => {
      const REPLACED = { container: 'haive-ddev-replaced', projectDir: '/repos/u/r' };
      ensureAppServing
        .mockResolvedValueOnce(DDEV_RUNTIME)
        .mockResolvedValueOnce({ ...DDEV_RUNTIME, handle: REPLACED });

      await runApply(
        { test: PHPUNIT, lint: PHPCS, typecheck: PHPSTAN },
        { runTest: true, runLint: true, runTypecheck: true },
      );

      expect(ensureAppServing).toHaveBeenCalledTimes(2);
      expect(new Set(slotExecs().map((c) => c[0].container))).toEqual(new Set([ENSURED.container]));
      const probe = ddevExec.mock.calls.find((c) => String(c[1]).includes('curl'));
      expect(probe?.[0].container, 'the smoke probed the handle from before the checks').toBe(
        REPLACED.container,
      );
    });

    it('probes the smoke through the ensured runtime and reports its url', async () => {
      const out = await runApply({ test: PHPUNIT }, { runTest: true });

      const probe = ddevExec.mock.calls.find((c) => String(c[1]).includes('curl'));
      expect(probe?.[0].container).toBe(ENSURED.container);
      expect(out.runtimeSmoke).toMatchObject({
        ran: true,
        passed: true,
        httpStatus: 200,
        url: 'http://r.ddev.site',
      });
    });

    it.each([
      [
        'an agent-authored .ddev defect',
        'DDEV cannot start: DDEV config is not valid YAML: .ddev/config.yaml cannot be parsed — ' +
          'Nested mappings are not allowed in compact mappings at line 14, column 13.',
        true,
      ],
      [
        'a host-level failure',
        "ddev start failed: your DDEV version 'v1.25.3' doesn't meet the constraint '= v1.24.8'",
        false,
      ],
    ])('routes %s the way the smoke wrapper did', async (_name, cause, routed) => {
      ensureAppServing.mockRejectedValue(new Error(cause));

      const err = await runApply({ test: PHPUNIT }, { runTest: true }).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(err?.message).toBe(
        `DDEV environment could not start for runtime verification: ${cause}`,
      );
      expect(route(err!.message)).toBe(routed);
    });

    it('defers a refusal on the only smoke acquisition when no checks ran', async () => {
      ensureAppServing.mockImplementationOnce(async (_ctx, onError) =>
        onError(new ConfigUnavailableError('get')),
      );
      await expect(runApply({ ddevMode: false }, {}, true)).rejects.toBeInstanceOf(
        RuntimeAdmissionDeferredError,
      );
    });

    it.each([
      ['app-runner', new RunnerAbsentError('absent')],
      ['app-runner', new RunnerProbeError('app', new Error())],
      ['app-runner', new activity.RunnerWaitError('wait')],
      ['ddev', new RunnerAbsentError('absent')],
    ] as const)(
      'handles a refused exec during the smoke probe (%s, case %#)',
      async (mode, error) => {
        ensureAppServing.mockResolvedValueOnce({ mode, handle: {}, url: 'http://localhost:3000' });
        if (mode === 'ddev') {
          const actual = await vi.importActual<typeof import('../../../sandbox/ddev-runner.js')>(
            '../../../sandbox/ddev-runner.js',
          );
          ddevExec.mockImplementationOnce(actual.ddevExec);
        }
        const busy = vi.spyOn(activity, 'whileRunnerBusy').mockRejectedValueOnce(error);
        try {
          const result = runApply({ ddevMode: mode === 'ddev' }, {}, true);
          if (error instanceof activity.RunnerWaitError) {
            await expect(result).rejects.toMatchObject({
              constructor: RuntimeAdmissionDeferredError,
              cause: error,
            });
            expect(recordLedgerEntry).not.toHaveBeenCalled();
          } else {
            expect((await result).runtimeSmoke).toMatchObject({
              ran: true,
              passed: null,
              httpStatus: null,
              errorExcerpt: expect.stringMatching(/not verified/i),
            });
          }
          expect(busy).toHaveBeenCalledOnce();
        } finally {
          busy.mockRestore();
        }
      },
    );

    it('keeps completed checks on a runner wait during the final smoke', async () => {
      ensureAppServing.mockResolvedValue({
        mode: 'app-runner',
        handle: {},
        url: 'http://localhost',
      });
      runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
      const busy = vi
        .spyOn(activity, 'whileRunnerBusy')
        .mockRejectedValueOnce(new activity.RunnerWaitError());
      try {
        const out = await runApply({ ddevMode: false, test: HOST_CHECK }, { runTest: true }, true);
        expect(out.test).toMatchObject({ ran: true, passed: true });
        expect(out.runtimeSmoke).toMatchObject({ ran: true, passed: null, httpStatus: null });
        expect(runStepCommandInSandbox).toHaveBeenCalledOnce();
      } finally {
        busy.mockRestore();
      }
    });

    it('records an unknown smoke when app-runner exec throws after acquisition', async () => {
      ensureAppServing.mockResolvedValueOnce({
        mode: 'app-runner',
        handle: {},
        url: 'http://localhost:3000',
      });
      const exec = vi
        .spyOn(appRunner, 'appRunnerExec')
        .mockRejectedValueOnce(new RunnerCollisionError('private-runner'));
      try {
        const out = await runApply({ ddevMode: false }, {}, true);
        expect(exec).toHaveBeenCalledOnce();
        expect(out.runtimeSmoke).toMatchObject({
          ran: true,
          passed: null,
          httpStatus: null,
          url: null,
          errorExcerpt: expect.stringMatching(/not verified/i),
        });
        expect(recordLedgerEntry.mock.calls[0]![3].text).toContain('runtime smoke: not verified');
        expect(applyCtx.logger.warn).toHaveBeenCalledWith(
          { errorClass: 'RunnerCollisionError' },
          expect.any(String),
        );
        expect(JSON.stringify(out)).not.toContain('private-runner');
      } finally {
        exec.mockRestore();
      }
    });

    it('records an unknown smoke without deferring when DDEV curl throws', async () => {
      ddevExec.mockRejectedValueOnce(new ConfigUnavailableError('get'));
      const result = await runApply({}, {});
      expect(result.runtimeSmoke).toMatchObject({ ran: true, passed: null, httpStatus: null });
    });

    it('records a silent relaunch as a failed smoke in the result and ledger', async () => {
      ensureAppServing.mockRejectedValueOnce(await silentAppFailure());
      const out = await runApply({ ddevMode: false }, {});
      expect(out.runtimeSmoke).toMatchObject({
        ran: true,
        passed: false,
        httpStatus: null,
        errorExcerpt: expect.stringContaining('did not answer'),
      });
      expect(applyCtx.logger.warn).toHaveBeenCalledWith(
        { errorClass: 'AppDidNotAnswerError', container: 'app', reason: 'app_unresponsive' },
        'runtime smoke failed during app relaunch',
      );
      expect(recordLedgerEntry.mock.calls[0]![3].text).toContain(
        'runtime smoke: the app did not answer',
      );
    });

    it('keeps launch diagnostics out of the unknown smoke, logs and ledger', async () => {
      const warn = vi.mocked(applyCtx.logger.warn).mockClear();
      ensureAppServing.mockRejectedValueOnce(
        Object.assign(new Error('private command'), { stderr: 'private output' }),
      );
      const out = await runApply({ ddevMode: false }, {}, true);
      expect(out.runtimeSmoke).toMatchObject({
        ran: true,
        passed: null,
        errorExcerpt: expect.stringMatching(/not verified/i),
      });
      expect(warn).toHaveBeenCalledWith({ errorClass: 'Error' }, expect.any(String));
      expect(JSON.stringify([out, recordLedgerEntry.mock.calls])).not.toContain('private');
    });

    it('without a runtime slot ensures once, after the host checks, and execs into no ddev runner', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });

      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), test: HOST_CHECK },
        { runTest: true },
      );

      expect(out.test).toMatchObject({ ran: true, passed: true });
      expect(ensureAppServing).toHaveBeenCalledTimes(1);
      expect(
        withDdevProgress.mock.invocationCallOrder[0]!,
        'the host check ran after the runtime was ensured',
      ).toBeLessThan(ensureAppServing.mock.invocationCallOrder[0]!);
      expect(ddevExec).not.toHaveBeenCalled();
    });

    it('reports a slot as unavailable when the ensure finds no runtime', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'none', url: null });

      const out = await runApply({ test: PHPUNIT }, { runTest: true });

      expect(out.test).toEqual({
        ran: false,
        passed: false,
        command: PHPUNIT.label,
        output: UNAVAILABLE,
        note: 'DDEV runner unavailable — test not run',
      });
      expect(ddevExec).not.toHaveBeenCalled();
    });

    it.each([
      ['no playwright test framework', { testFramework: null }, { runTest: true }],
      ['the test slot unticked', { testFramework: 'playwright' }, { runTest: false }],
    ])('does not provision playwright with %s', async (_name, detected, formValues) => {
      await runApply({ test: PHPUNIT, ...detected }, formValues);

      expect(ensureDdevPlaywrightBrowsers).not.toHaveBeenCalled();
      expect(killStalePlaywrightRuns).not.toHaveBeenCalled();
    });
  });

  // The step runner tells a Stop from a failure only by `instanceof TaskCancelledError`, so the boot
  // wrapper must not turn a cancel into the plain Error it makes of every other boot failure.
  describe('a Stop during the boot stays a cancel', () => {
    const smoke = () => runRuntimeSmoke(smokeCtx, { failOnDdevBootError: true });
    const apply = () => runApply({ test: PHPUNIT }, { runTest: true });
    const rejection = (run: () => Promise<unknown>) =>
      run().then(
        () => null,
        (e: unknown) => e,
      );

    it('runRuntimeSmoke rethrows the cancel as it is, whatever message it carries', async () => {
      const cancel = new TaskCancelledError('stopped from the task page');
      ensureAppServing.mockRejectedValueOnce(cancel);

      expect(await rejection(smoke), 'the cancel was rewrapped as a boot failure').toBe(cancel);
    });

    it('apply lets the cancel out of the earlier ensure as it is, before any slot execs', async () => {
      const cancel = new TaskCancelledError('stopped from the task page');
      ensureAppServing.mockRejectedValueOnce(cancel);

      expect(await rejection(apply), 'the cancel was rewrapped as a boot failure').toBe(cancel);
      expect(ddevExec, 'a slot ran against a runtime that never booted').not.toHaveBeenCalled();
    });

    it.each([
      ['runRuntimeSmoke', smoke],
      ['apply', apply],
    ])('%s still rewraps an ordinary error that only mentions a cancel', async (_name, run) => {
      ensureAppServing.mockRejectedValueOnce(new Error('task cancelled'));

      const err = (await rejection(run)) as Error;

      expect(err).not.toBeInstanceOf(TaskCancelledError);
      expect(err.message).toBe(
        'DDEV environment could not start for runtime verification: task cancelled',
      );
    });
  });

  describe('a host check runs in the task sandbox, never on the worker', () => {
    const NO_SUCH_BIN = {
      kind: 'host' as const,
      label: 'no-such-bin run',
      argv: ['no-such-bin-haive', 'run', 'test'],
    };
    beforeEach(() => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
    });

    it('hands the argv to the sandbox helper, so a binary the worker lacks still runs', async () => {
      runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });

      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), test: NO_SUCH_BIN },
        { runTest: true },
      );

      expect(runStepCommandInSandbox).toHaveBeenCalledTimes(1);
      expect(runStepCommandInSandbox.mock.calls[0]![1]).toMatchObject({
        argv: ['no-such-bin-haive', 'run', 'test'],
        timeoutMs: 600_000,
      });
      expect(out.test).toMatchObject({ ran: true, passed: true, output: 'ok' });
    });

    it('reports a command the sandbox did not run as not run, with its note', async () => {
      const note = 'not run: pnpm is not in the sandbox image';
      runStepCommandInSandbox.mockResolvedValue({ ran: false, note });

      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), test: NO_SUCH_BIN },
        { runTest: true },
      );

      expect(out.test).toMatchObject({ ran: false, passed: false, note });
    });

    it('takes a failing exit code and an excerpt of the output from the sandbox run', async () => {
      const long = `FIRST\n${'noise line\n'.repeat(950)}Tests: 3 failed`;
      runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 1, output: long });

      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), test: NO_SUCH_BIN },
        { runTest: true },
      );

      expect(out.test.passed).toBe(false);
      expect(out.test.output.length).toBeLessThanOrEqual(4000);
      expect(out.test.output.endsWith('Tests: 3 failed')).toBe(true);
    });
  });

  describe('configs declined below the root, when only some checks ran', () => {
    const LINT = { kind: 'host' as const, label: 'pnpm run lint', argv: ['pnpm', 'run', 'lint'] };
    const TEST = { kind: 'host' as const, label: 'pnpm run test', argv: ['pnpm', 'run', 'test'] };
    const TYPE = { kind: 'host' as const, label: 'pnpm run tsc', argv: ['pnpm', 'run', 'tsc'] };
    const declinedConfigs = ['sub/phpunit.xml'];
    beforeEach(() => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
      runStepCommandInSandbox.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
    });

    it('names them in the slot notes when lint ran and test had no runner', async () => {
      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), lint: LINT, declinedConfigs },
        { runLint: true },
      );
      expect(out.lint.ran).toBe(true);
      expect(out.degradedNote).toContain('sub/phpunit.xml');
      expect(out.degradedNote).toContain('the repository root');
      expect(out.degradedNote).toContain("Declare commands on the repository's Tooling page.");
      expect(out.degradedNote).not.toContain('No verification check ran');
    });

    it('says nothing when every slot has a runner', async () => {
      const out = await runApply(
        {
          ddevMode: false,
          workspacePath: tmpdir(),
          test: TEST,
          lint: LINT,
          typecheck: TYPE,
          declinedConfigs,
        },
        { runTest: true, runLint: true, runTypecheck: true },
      );
      expect(out.test.ran).toBe(true);
      expect(out.degradedNote).toBeUndefined();
    });

    it('adds nothing when no config was declined', async () => {
      const out = await runApply(
        { ddevMode: false, workspacePath: tmpdir(), lint: LINT },
        { runLint: true },
      );
      expect(out.lint.ran).toBe(true);
      expect(out.degradedNote).toBeUndefined();
    });
  });

  describe('stores both ends of a long check output', () => {
    const hostCheck = (script: string) => ({
      kind: 'host' as const,
      label: 'noisy',
      argv: [process.execPath, '-e', script],
    });
    const LONG = `FIRST\n${'noise line\n'.repeat(950)}Tests: 3 failed`;

    it('keeps the start and the verdict of a long host run, within the cap', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
      const out = await runApply(
        {
          ddevMode: false,
          workspacePath: tmpdir(),
          test: hostCheck(`process.stdout.write(${JSON.stringify(LONG)}); process.exitCode = 1`),
        },
        { runTest: true },
      );

      expect(LONG.length).toBeGreaterThan(10_000);
      expect(out.test.output.startsWith('FIRST\n')).toBe(true);
      expect(out.test.output.endsWith('Tests: 3 failed')).toBe(true);
      expect(out.test.output).toMatch(/\[… [\d,]+ characters? omitted …\]/);
      expect(out.test.output.length).toBeLessThanOrEqual(4000);
    });

    it('keeps both ends of a long DDEV run too', async () => {
      ddevExec.mockResolvedValue({ exitCode: 1, output: LONG });
      const out = await runApply({ test: PHPUNIT }, { runTest: true });

      expect(out.test.output.startsWith('FIRST\n')).toBe(true);
      expect(out.test.output.endsWith('Tests: 3 failed')).toBe(true);
      expect(out.test.output.length).toBeLessThanOrEqual(4000);
    });

    it('keeps both ends of a failing host run that exits non-zero with stderr', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
      const out = await runApply(
        {
          ddevMode: false,
          workspacePath: tmpdir(),
          test: hostCheck(`process.stderr.write(${JSON.stringify(LONG)}); process.exitCode = 2`),
        },
        { runTest: true },
      );

      expect(out.test.output.startsWith('FIRST\n')).toBe(true);
      expect(out.test.output.endsWith('Tests: 3 failed')).toBe(true);
    });

    it('stores a 3,999 character output byte for byte', async () => {
      ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
      const out = await runApply(
        {
          ddevMode: false,
          workspacePath: tmpdir(),
          test: hostCheck("process.stdout.write('x'.repeat(3998) + '!'); process.exitCode = 1"),
        },
        { runTest: true },
      );

      expect(out.test.output).toBe(`${'x'.repeat(3998)}!`);
    });
  });

  describe('lint limited to the lines the change wrote', () => {
    const PHPCS_HOST = buildVerifyCommand({ runner: 'phpcs' }, false)!;
    const WHOLE: ChangedFileLines = { whole: true, ranges: [] };
    const changed = (entries: Record<string, ChangedFileLines>): ChangedLineMap =>
      new Map(Object.entries(entries));
    const rangesIn = (file: string, ...r: [number, number][]) =>
      changed({ [file]: { whole: false, ranges: r } });
    const reportJson = (
      files: Record<string, number[]>,
      type: 'ERROR' | 'WARNING' = 'ERROR',
    ): string =>
      JSON.stringify({
        totals: { errors: 0, warnings: 0 },
        files: Object.fromEntries(
          Object.entries(files).map(([file, lines]) => [
            file,
            {
              errors: type === 'ERROR' ? lines.length : 0,
              warnings: type === 'WARNING' ? lines.length : 0,
              messages: lines.map((line) => ({
                message: `Problem on line ${line}`,
                source: 'Drupal.Test.Sniff',
                severity: 5,
                fixable: false,
                type,
                line,
                column: 1,
              })),
            },
          ]),
        ),
      });
    const ledgerText = (): string => recordLedgerEntry.mock.calls[0]![3].text as string;
    const evaluate = (out: unknown) => phase5VerifyStep.fixLoop!.evaluate(out as never);
    const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const REPORT_FLAG = '--report-json=';
    const FLAGGED_ARGV_LENGTH = 3;

    /** The first slot run lasts `ms` on the clock the step times its runs with. */
    function firstRunTakes(ms: number): void {
      vi.useFakeTimers({ toFake: ['performance'] });
      withDdevProgress.mockImplementationOnce((async (
        _ctx: unknown,
        _label: string,
        run: (onLine: () => void) => Promise<unknown>,
      ) => {
        try {
          return await run(() => {});
        } finally {
          vi.advanceTimersByTime(ms);
        }
      }) as never);
    }

    let workspace: string;
    beforeEach(async () => {
      workspace = await mkdtemp(path.join(tmpdir(), 'verify-lint-'));
    });
    afterEach(async () => {
      vi.useRealTimers();
      await rm(workspace, { recursive: true, force: true });
    });

    describe('on the host', () => {
      /** A `vendor/bin/phpcs` that logs its argv, then answers as told: the flagged run (one that
       *  asks for a JSON report) writes `report` where it was asked to, the plain run does not. */
      const FAKE_PHPCS = `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls.log', JSON.stringify(args) + '\\n');
const plan = JSON.parse(fs.readFileSync('fake-phpcs.json', 'utf8'));
const flag = args.find((a) => a.startsWith('${REPORT_FLAG}'));
const run = flag ? plan.flagged : plan.plain;
if (flag && typeof run.report === 'string') {
  fs.writeFileSync(flag.slice('${REPORT_FLAG}'.length), run.report);
}
process.stdout.write(run.console ?? '');
process.exitCode = run.exit;
`;
      interface Answer {
        exit: number;
        console?: string;
        report?: string;
      }
      async function installPhpcs(
        plan: { flagged: Answer; plain?: Answer },
        root = workspace,
      ): Promise<void> {
        const bin = path.join(root, 'vendor/bin/phpcs');
        await mkdir(path.dirname(bin), { recursive: true });
        await writeFile(bin, `#!${process.execPath}\n${FAKE_PHPCS}`);
        await chmod(bin, 0o755);
        await writeFile(
          path.join(root, 'fake-phpcs.json'),
          JSON.stringify({ plain: { exit: 2 }, ...plan }),
        );
      }
      const calls = async (root = workspace): Promise<string[][]> =>
        (await readFile(path.join(root, 'calls.log'), 'utf8').catch(() => ''))
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      const reportsLeft = () => readdir(path.join(workspace, '.haive/verify'));

      function lintApply(map: ChangedLineMap | null, lint = PHPCS_HOST, root = workspace) {
        collectChangedLineMap.mockResolvedValue(map);
        return runApply({ ddevMode: false, workspacePath: root, lint }, { runLint: true });
      }

      beforeEach(() => {
        ensureAppServing.mockResolvedValue({ mode: 'host', url: 'http://localhost' });
      });

      describe('beside a JS lint script', () => {
        const JS_LINT = HOST_CHECK;
        const twoRunners = (map: ChangedLineMap | null) => {
          collectChangedLineMap.mockResolvedValue(map);
          return runApply(
            { ddevMode: false, workspacePath: workspace, lint: JS_LINT, phpLint: PHPCS_HOST },
            { runLint: true },
          );
        };

        it('fails the step on a violation the change wrote, and names only the php lint section', async () => {
          await installPhpcs({
            flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) },
          });

          const out = await twoRunners(rangesIn('src/a.php', [10, 12]));

          expect(out.lint).toMatchObject({ ran: true, passed: true });
          expect(out.phpLint).toMatchObject({
            ran: true,
            passed: false,
            command: 'vendor/bin/phpcs',
            scope: { blocking: 1, preExisting: 0 },
          });
          expect(out.passed).toBe(false);
          const diagnosis = evaluate(out)?.diagnosis ?? '';
          expect(diagnosis).toContain('### php lint failed (`vendor/bin/phpcs`)');
          expect(diagnosis).not.toMatch(/^### lint failed/m);
          expect(ledgerText()).toContain('php lint: `vendor/bin/phpcs` FAILS on lines');
        });

        it('passes when both runners pass, and skips both when lint is unticked', async () => {
          await installPhpcs({ flagged: { exit: 0, report: reportJson({}) } });

          const green = await twoRunners(rangesIn('src/a.php', [10, 12]));
          expect(green.passed).toBe(true);
          expect(green.phpLint).toMatchObject({ ran: true, passed: true });

          collectChangedLineMap.mockResolvedValue(null);
          const off = await runApply(
            { ddevMode: false, workspacePath: workspace, lint: JS_LINT, phpLint: PHPCS_HOST },
            { runLint: false },
          );
          expect(off.lint.ran).toBe(false);
          expect(off.phpLint).toMatchObject({ ran: false });
        });
      });

      it('runs one lint and writes no phpLint key for a detect stored without one', async () => {
        const out = await runApply(
          { ddevMode: false, workspacePath: workspace, lint: HOST_CHECK },
          { runLint: true },
        );

        expect(out.lint).toMatchObject({ ran: true, passed: true });
        expect('phpLint' in out).toBe(false);
        expect(ledgerText()).not.toContain('php lint');
      });

      it('passes a failing phpcs whose every violation is on a line the change did not write', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: reportJson({ 'src/legacy.php': [3, 4, 90] }) },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: '3 pre-existing violation(s) elsewhere predate this change — not blocking.',
          scope: { blocking: 0, preExisting: 3 },
        });
        expect(out.passed).toBe(true);
        expect(evaluate(out)).toBeNull();
        expect(ledgerText()).toContain(
          'lint: `vendor/bin/phpcs` passes on changed lines (3 pre-existing)',
        );
        expect(out.degradedNote).toBeUndefined();
        expect(ddevExec).not.toHaveBeenCalled();
      });

      it('asks for the JSON report under .haive/verify with the workspace as basepath, and removes it', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: reportJson({ 'src/legacy.php': [3] }) },
        });

        await lintApply(rangesIn('src/a.php', [10, 12]));

        const [argv, ...rest] = await calls();
        expect(rest).toEqual([]);
        expect(argv).toHaveLength(FLAGGED_ARGV_LENGTH);
        expect(argv![0]).toBe('--report=full');
        expect(argv![1]).toMatch(
          new RegExp(
            `^${REPORT_FLAG}${escaped(workspace)}/\\.haive/verify/phpcs-[0-9a-f]{16}\\.json$`,
          ),
        );
        expect(argv![2]).toBe(`--basepath=${workspace}`);
        expect(await reportsLeft()).toEqual([]);
      });

      it('fails on the violations on lines the change wrote, and says how many it left', async () => {
        await installPhpcs({
          flagged: {
            exit: 2,
            report: reportJson({ 'src/a.php': [3, 11, 12, 90], 'src/legacy.php': [5] }),
          },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: false,
          command: 'vendor/bin/phpcs',
          output: [
            'src/a.php:11: [ERROR] Problem on line 11 (Drupal.Test.Sniff)',
            'src/a.php:12: [ERROR] Problem on line 12 (Drupal.Test.Sniff)',
            '3 pre-existing violation(s) elsewhere predate this change — do not edit code to clear them.',
          ].join('\n'),
          scope: { blocking: 2, preExisting: 3 },
        });
        expect(out.passed).toBe(false);
        expect(evaluate(out)).toEqual({
          blocking: true,
          diagnosis: `### lint failed (\`vendor/bin/phpcs\`)\n${out.lint.output}`,
        });
        expect(ledgerText()).toContain('lint: `vendor/bin/phpcs` FAILS on lines this change wrote');
        expect(out.degradedNote).toBeUndefined();
      });

      it('counts every line of a file only git or an agent named', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: reportJson({ 'src/new.php': [1, 500] }) },
        });

        const out = await lintApply(changed({ 'src/new.php': WHOLE }));

        expect(out.lint.scope).toEqual({ blocking: 2, preExisting: 0 });
        expect(out.lint.output).toContain('src/new.php:500:');
        expect(out.lint.output).not.toContain('pre-existing');
      });

      it('passes a phpcs that exits 0 and wrote no report, without running it again', async () => {
        await installPhpcs({ flagged: { exit: 0 } });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: '',
        });
        expect(await calls()).toHaveLength(1);
        expect(ledgerText()).toContain('lint: `vendor/bin/phpcs` passes;');
      });

      it('passes a phpcs that exits 0 and left a report cut off, without running it again', async () => {
        await installPhpcs({
          flagged: { exit: 0, report: '{"files":{"src/a.php":{"messages":[{"message":"x"' },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: '',
        });
        expect(await calls()).toHaveLength(1);
        expect(await reportsLeft()).toEqual([]);
      });

      it('fails on an error on a line the change wrote even though phpcs exits 0', async () => {
        await installPhpcs({
          flagged: { exit: 0, report: reportJson({ 'src/a.php': [11, 90] }) },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: false,
          command: 'vendor/bin/phpcs',
          output: [
            'src/a.php:11: [ERROR] Problem on line 11 (Drupal.Test.Sniff)',
            '1 pre-existing violation(s) elsewhere predate this change — do not edit code to clear them.',
          ].join('\n'),
          scope: { blocking: 1, preExisting: 1 },
        });
        expect(out.passed).toBe(false);
        expect(evaluate(out)).toEqual({
          blocking: true,
          diagnosis: `### lint failed (\`vendor/bin/phpcs\`)\n${out.lint.output}`,
        });
        expect(ledgerText()).toContain('lint: `vendor/bin/phpcs` FAILS on lines this change wrote');
        expect(await calls()).toHaveLength(1);
        expect(await reportsLeft()).toEqual([]);
      });

      it.each([0, 1, 2])(
        'fails on a warning on a line the change wrote, whatever phpcs exits with (%i)',
        async (exit) => {
          await installPhpcs({
            flagged: { exit, report: reportJson({ 'src/a.php': [11] }, 'WARNING') },
          });

          const out = await lintApply(rangesIn('src/a.php', [10, 12]));

          expect(out.lint).toEqual({
            ran: true,
            passed: false,
            command: 'vendor/bin/phpcs',
            output: 'src/a.php:11: [WARNING] Problem on line 11 (Drupal.Test.Sniff)',
            scope: { blocking: 1, preExisting: 0 },
          });
          expect(out.passed).toBe(false);
          expect(await calls()).toHaveLength(1);
        },
      );

      it('passes, counting what predates the change, when phpcs exits 0 and none of it is on a line the change wrote', async () => {
        await installPhpcs({
          flagged: { exit: 0, report: reportJson({ 'src/legacy.php': [3, 4, 90] }) },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: '3 pre-existing violation(s) elsewhere predate this change — not blocking.',
          scope: { blocking: 0, preExisting: 3 },
        });
        expect(out.passed).toBe(true);
        expect(evaluate(out)).toBeNull();
        expect(ledgerText()).toContain(
          'lint: `vendor/bin/phpcs` passes on changed lines (3 pre-existing)',
        );
        expect(await calls()).toHaveLength(1);
      });

      it('passes a phpcs that exits 0 with a clean report', async () => {
        await installPhpcs({ flagged: { exit: 0, report: reportJson({ 'src/a.php': [] }) } });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: '',
          scope: { blocking: 0, preExisting: 0 },
        });
        expect(out.passed).toBe(true);
        expect(ledgerText()).toContain('lint: `vendor/bin/phpcs` passes;');
        expect(await calls()).toHaveLength(1);
      });

      it('re-runs the original command and keeps its verdict when phpcs wrote no report', async () => {
        await installPhpcs({
          flagged: { exit: 255, console: 'PHP Fatal error: Permission denied' },
          plain: { exit: 2, console: 'FILE: src/a.php\nFOUND 1 ERROR' },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        const all = await calls();
        expect(all).toHaveLength(2);
        expect(all[0]).toHaveLength(FLAGGED_ARGV_LENGTH);
        expect(all[1]).toEqual([]);
        expect(out.lint).toEqual({
          ran: true,
          passed: false,
          command: 'vendor/bin/phpcs',
          output: 'FILE: src/a.php\nFOUND 1 ERROR',
          note: 'lint verdict unscoped: phpcs wrote no report',
        });
        expect(out.passed).toBe(false);
        expect(out.degradedNote).toContain('`lint verdict unscoped: phpcs wrote no report`');
        expect(evaluate(out)?.diagnosis).toBe(
          '### lint failed (`vendor/bin/phpcs`)\nFILE: src/a.php\nFOUND 1 ERROR',
        );
      });

      it('re-runs the original command when the report is cut off, and removes what was left', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: '{"files":{"src/a.php":{"messages":[{"message":"x"' },
          plain: { exit: 2, console: 'raw report' },
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(await calls()).toHaveLength(2);
        expect(out.lint).toMatchObject({
          passed: false,
          output: 'raw report',
          note: 'lint verdict unscoped: the report is malformed',
        });
        expect(out.lint.scope).toBeUndefined();
        expect(await reportsLeft()).toEqual([]);
      });

      it.each([
        ['wrote no report', undefined],
        ['left a report cut off', '{"files":{"src/a.php":{"messages":[{"message":"x"'],
      ])(
        'does not re-run a flagged run that used the whole time limit and %s',
        async (_name, report) => {
          await installPhpcs({
            flagged: { exit: 1, console: 'partial console', report },
            plain: { exit: 2, console: 'raw report' },
          });
          firstRunTakes(600_000);

          const out = await lintApply(rangesIn('src/a.php', [10, 12]));

          expect(await calls()).toHaveLength(1);
          expect(out.lint).toEqual({
            ran: false,
            passed: false,
            command: 'vendor/bin/phpcs',
            output: 'partial console',
            note: 'phpcs reached its time limit — lint not verified',
          });
          expect(out.passed).toBe(true);
          expect(out.degradedNote).toContain('phpcs reached its time limit — lint not verified');
          expect(evaluate(out)).toBeNull();
          expect(await reportsLeft()).toEqual([]);
        },
      );

      it('still re-runs a flagged run that failed far inside the time limit', async () => {
        await installPhpcs({
          flagged: { exit: 255 },
          plain: { exit: 2, console: 'raw report' },
        });
        firstRunTakes(60_000);

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(await calls()).toHaveLength(2);
        expect(out.lint.note).toBe('lint verdict unscoped: phpcs wrote no report');
      });

      it('runs the original command once, unflagged, when the change could not be measured', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) },
          plain: { exit: 2, console: 'raw report' },
        });

        const out = await lintApply(null);

        expect(await calls()).toEqual([[]]);
        expect(out.lint).toEqual({
          ran: true,
          passed: false,
          command: 'vendor/bin/phpcs',
          output: 'raw report',
          note: 'lint verdict unscoped: the change could not be measured',
        });
      });

      it('puts no note on an unscoped lint that passes', async () => {
        await installPhpcs({ flagged: { exit: 0 }, plain: { exit: 0, console: 'clean' } });

        const out = await lintApply(null);

        expect(out.lint).toEqual({
          ran: true,
          passed: true,
          command: 'vendor/bin/phpcs',
          output: 'clean',
        });
        expect(out.degradedNote).toBeUndefined();
      });

      it('does not block, and says the lint did not run, when vendor/bin/phpcs is missing', async () => {
        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        const note = 'not run: vendor/bin/phpcs is not in the sandbox image';
        expect(out.lint).toEqual({
          ran: false,
          passed: false,
          command: 'vendor/bin/phpcs',
          output: note,
          note,
        });
        expect(out.passed).toBe(true);
        expect(evaluate(out)).toBeNull();
        expect(out.degradedNote).toContain(note);
        expect(out.degradedNote).not.toContain('not selected');
        expect(ledgerText()).toContain(`lint: ${note}`);
      });

      it('treats an exit 127 from phpcs the same way, without a second run', async () => {
        await installPhpcs({ flagged: { exit: 127, console: 'env: php: not found' } });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toMatchObject({
          ran: false,
          passed: false,
          note: 'vendor/bin/phpcs not found — lint not run',
        });
        expect(out.passed).toBe(true);
        expect(await calls()).toHaveLength(1);
      });

      it('runs a project lint script exactly as before, noting that its verdict is unscoped', async () => {
        const record =
          "require('node:fs').appendFileSync('calls.log', JSON.stringify(process.argv.slice(1)) + '\\n');";
        const script = (exit: number) => ({
          kind: 'host' as const,
          label: 'composer phpcs',
          argv: [process.execPath, '-e', `${record} process.exit(${exit})`],
        });

        const failing = await lintApply(rangesIn('src/a.php', [10, 12]), script(1));
        const passing = await lintApply(rangesIn('src/a.php', [10, 12]), script(0));

        expect(await calls()).toEqual([[], []]);
        expect(collectChangedLineMap).not.toHaveBeenCalled();
        expect(failing.lint).toEqual({
          ran: true,
          passed: false,
          command: 'composer phpcs',
          output: '',
          note: 'lint verdict unscoped: project script',
        });
        expect(failing.degradedNote).toContain('lint verdict unscoped: project script');
        expect(passing.lint).toEqual({
          ran: true,
          passed: true,
          command: 'composer phpcs',
          output: '',
        });
      });

      it('falls back to the unscoped verdict when the report directory cannot be made', async () => {
        await installPhpcs({ flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) } });
        await writeFile(path.join(workspace, '.haive'), 'a file where the directory should be');

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(await calls()).toEqual([[]]);
        expect(out.lint.note).toBe(
          'lint verdict unscoped: the report directory could not be prepared',
        );
      });

      it('scopes a workspace whose host path has a space, since the sandbox sees a fixed path', async () => {
        const spaced = path.join(workspace, 'with space');
        await mkdir(spaced);
        await installPhpcs(
          { flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) } },
          spaced,
        );

        const out = await lintApply(rangesIn('src/a.php', [10, 12]), PHPCS_HOST, spaced);

        expect(out.lint.scope).toEqual({ blocking: 1, preExisting: 0 });
      });

      // Root writes into a 0555 directory, so there is no unwritable directory to observe as root.
      it.skipIf(process.getuid?.() === 0)(
        'makes the report directory writable for the sandbox user before phpcs writes into it',
        async () => {
          await installPhpcs({
            flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) },
            plain: { exit: 2, console: 'raw report' },
          });
          const dir = path.join(workspace, '.haive/verify');
          await mkdir(dir, { recursive: true });
          await chmod(dir, 0o555);
          try {
            const out = await lintApply(rangesIn('src/a.php', [10, 12]));

            expect(out.lint.scope).toEqual({ blocking: 1, preExisting: 0 });
          } finally {
            await chmod(dir, 0o755);
          }
        },
      );

      it('asks for the report at the sandbox workdir, which the worker reads back from the worktree', async () => {
        await installPhpcs({
          flagged: { exit: 2, report: reportJson({ 'src/a.php': [11] }) },
        });

        await lintApply(rangesIn('src/a.php', [10, 12]));

        const sent = runStepCommandInSandbox.mock.calls[0]![1].argv as string[];
        expect(sent[0]).toBe('vendor/bin/phpcs');
        expect(sent[2]).toMatch(
          new RegExp(
            `^${REPORT_FLAG}${SANDBOX_WORKDIR}/\\.haive/verify/phpcs-[0-9a-f]{16}\\.json$`,
          ),
        );
        expect(sent[3]).toBe(`--basepath=${SANDBOX_WORKDIR}`);
      });

      it('does not block, and says why, when the sandbox cannot run phpcs', async () => {
        runStepCommandInSandbox.mockResolvedValue({
          ran: false,
          note: 'not run: no CLI provider, so no sandbox image',
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toMatchObject({
          ran: false,
          passed: false,
          note: 'not run: no CLI provider, so no sandbox image',
        });
        expect(out.passed).toBe(true);
        expect(runStepCommandInSandbox).toHaveBeenCalledTimes(1);
      });
    });

    describe('in DDEV mode', () => {
      const PHPCS = buildVerifyCommand({ runner: 'phpcs' }, true)!;
      const FLAGGED =
        /^exec vendor\/bin\/phpcs --report=full --report-json=\/var\/www\/html\/\.haive\/verify\/phpcs-[0-9a-f]{16}\.json --basepath=\/var\/www\/html$/;

      /** The container writes the report at its path; the host sees it under the workspace. */
      function runnerAnswers(plan: { flagged: [number, string | null]; plain?: [number, string] }) {
        ddevExec.mockImplementation(async (_handle: unknown, args: string) => {
          if (args.includes('curl')) {
            return { exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\nok\nHAIVE_HTTP_CODE=200' };
          }
          const target = /--report-json=(\S+)/.exec(args)?.[1];
          if (target === undefined)
            return { exitCode: plan.plain?.[0] ?? 2, output: plan.plain?.[1] ?? '' };
          const [exitCode, report] = plan.flagged;
          if (report !== null) await writeFile(target.replace('/var/www/html', workspace), report);
          return { exitCode, output: 'console report' };
        });
      }

      function lintApply(map: ChangedLineMap | null) {
        collectChangedLineMap.mockResolvedValue(map);
        return runApply({ workspacePath: workspace, lint: PHPCS }, { runLint: true });
      }

      it('asks the container for the report at the project mount and scopes what it wrote', async () => {
        runnerAnswers({
          flagged: [2, reportJson({ 'src/a.php': [11], 'src/legacy.php': [3, 4] })],
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(slotExecs().map((c) => c[1])).toEqual([expect.stringMatching(FLAGGED)]);
        expect(out.lint).toMatchObject({
          ran: true,
          passed: false,
          command: 'ddev exec vendor/bin/phpcs',
          scope: { blocking: 1, preExisting: 2 },
        });
        expect(out.lint.output).toContain('src/a.php:11: [ERROR] Problem on line 11');
        expect(await readdir(path.join(workspace, '.haive/verify'))).toEqual([]);
      });

      it('passes when only pre-existing violations remain', async () => {
        runnerAnswers({ flagged: [2, reportJson({ 'src/legacy.php': [3, 4] })] });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toMatchObject({
          ran: true,
          passed: true,
          scope: { blocking: 0, preExisting: 2 },
        });
        expect(out.passed).toBe(true);
      });

      it('fails on a violation on a line the change wrote even though the container exits 0', async () => {
        runnerAnswers({
          flagged: [0, reportJson({ 'src/a.php': [11], 'src/legacy.php': [3, 4] })],
        });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(slotExecs().map((c) => c[1])).toEqual([expect.stringMatching(FLAGGED)]);
        expect(out.lint).toMatchObject({
          ran: true,
          passed: false,
          command: 'ddev exec vendor/bin/phpcs',
          scope: { blocking: 1, preExisting: 2 },
        });
        expect(out.lint.output).toContain('src/a.php:11: [ERROR] Problem on line 11');
        expect(out.passed).toBe(false);
      });

      it('does not block, and says the lint did not run, on exit 127', async () => {
        runnerAnswers({ flagged: [127, null] });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toMatchObject({
          ran: false,
          note: 'vendor/bin/phpcs not found — lint not run',
        });
        expect(out.passed).toBe(true);
        expect(slotExecs()).toHaveLength(1);
      });

      it('re-runs exactly the original command when the container wrote no report', async () => {
        runnerAnswers({ flagged: [255, null], plain: [2, 'raw report'] });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(slotExecs().map((c) => c[1])).toEqual([
          expect.stringMatching(FLAGGED),
          'exec vendor/bin/phpcs',
        ]);
        expect(out.lint).toMatchObject({
          passed: false,
          output: 'raw report',
          note: 'lint verdict unscoped: phpcs wrote no report',
        });
      });

      it('does not re-run a flagged run that used the whole time limit', async () => {
        runnerAnswers({ flagged: [1, null], plain: [2, 'raw report'] });
        firstRunTakes(600_000);

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(slotExecs().map((c) => c[1])).toEqual([expect.stringMatching(FLAGGED)]);
        expect(out.lint).toEqual({
          ran: false,
          passed: false,
          command: 'ddev exec vendor/bin/phpcs',
          output: 'console report',
          note: 'phpcs reached its time limit — lint not verified',
        });
      });

      it('reports the runner as unavailable without measuring the change or making a directory', async () => {
        ensureAppServing.mockResolvedValue({ mode: 'none', url: null });

        const out = await lintApply(rangesIn('src/a.php', [10, 12]));

        expect(out.lint).toEqual({
          ran: false,
          passed: false,
          command: PHPCS.label,
          output: UNAVAILABLE,
          note: 'DDEV runner unavailable — lint not run',
        });
        expect(collectChangedLineMap).not.toHaveBeenCalled();
        expect(await readdir(workspace)).toEqual([]);
      });
    });
  });

  // The wrapper's sentence is Haive's too, so it joins the message and the diagnosis alike.
  describe('a guard failure during the boot keeps its advice apart', () => {
    const lead = 'DDEV environment could not start for runtime verification: ';
    const smoke = () => runRuntimeSmoke(smokeCtx, { failOnDdevBootError: true });
    const apply = () => runApply({ test: PHPUNIT }, { runTest: true });

    it.each([
      ['runRuntimeSmoke', smoke],
      ['apply', apply],
    ])('%s rewraps it as the same kind of error, the sentence on both texts', async (_n, run) => {
      const guard = ddevGuardFailure({
        problem: `${DDEV_CONFIG_YAML_PREFIX} .ddev/config.yaml cannot be parsed.`,
        advice: 'Wrap the whole command in double quotes.',
      });
      ensureAppServing.mockRejectedValueOnce(guard);

      const err = await run().then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(AdvisedStepError);
      const failure = err as AdvisedStepError;
      expect(failure.message).toBe(`${lead}${guard.message}`);
      expect(failure.diagnosis).toBe(`${lead}${guard.diagnosis}`);
      expect(failure.advice).toBe(guard.advice);
      expect(route(failure.message), 'the wrapped message no longer routes').toBe(true);
    });
  });
});

describe('buildVerifyDegradedNote without a repair command', () => {
  it('leaves the repair part out', () => {
    const note = buildVerifyDegradedNote({ reason: 'the web server could not start' }, '');
    expect(note).toContain('the web server could not start');
    expect(note).not.toContain('Repair with');
    expect(note).toContain('no fix round was started');
    expect(note).toContain('Check that the change still lets the app start.');
    expect(note).not.toContain('can repair this');
  });

  it('keeps the wording of a blocker that has a repair', () => {
    const note = buildVerifyDegradedNote({ reason: 'r', repair: 'fix it' }, '');
    expect(note).toContain('no fix round can repair this. Repair with: `fix it`');
  });
});
