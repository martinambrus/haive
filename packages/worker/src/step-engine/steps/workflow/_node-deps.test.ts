import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  run: vi.fn(),
  ddevExec: vi.fn(),
  ddevRunnerLife: vi.fn(async () => ({ state: 'up' as const, startedAt: 'T0' })),
  ensureAppServing: vi.fn(),
  ensureBrowsers: vi.fn(),
  killStale: vi.fn(),
}));

vi.mock('../../../sandbox/step-command.js', () => ({ runStepCommandInSandbox: m.run }));
vi.mock('./_app-runtime.js', () => ({
  ensureAppServing: m.ensureAppServing,
  withDdevProgress: <T>(_c: unknown, _l: string, run: (onLine: () => void) => T) => run(() => {}),
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  ddevExec: m.ddevExec,
  ddevRunnerLife: m.ddevRunnerLife,
}));
vi.mock('../../../sandbox/ddev-playwright.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-playwright.js')>()),
  ensureDdevPlaywrightBrowsers: m.ensureBrowsers,
  killStalePlaywrightRuns: m.killStale,
}));
vi.mock('../../task-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../task-ledger.js')>()),
  recordLedgerEntry: vi.fn(),
}));

import { CHECK_RESULT_ROLES } from '@haive/shared/step-outputs';
import { canonicalCheckResult } from '../../check-result-output.js';
import { buildDeclaredCommand, buildVerifyCommand, phase5VerifyStep } from './08-phase-5-verify.js';
import { testManagementStep } from './08b-test-management.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';
import { buildVerificationStamp } from './_commit-verification.js';

const ctx = {
  taskId: 'aaaaaaaa-0000-4000-8000-000000000001',
  taskStepId: 'step-1',
  round: 0,
  db: {},
  logger: { info: vi.fn(), warn: vi.fn() },
  emitProgress: vi.fn(async () => {}),
} as never;

const exec = promisify(execFile);
const LOCK = 'lockfileVersion: 9\n';
const PKG = '{"scripts":{"test":"turbo test"}}\n';
let ws = '';

const exists = (rel: string) =>
  lstat(path.join(ws, rel)).then(
    () => true,
    () => false,
  );
const file = (rel: string) => readFile(path.join(ws, rel), 'utf8');
const put = (rel: string, body: string) => writeFile(path.join(ws, rel), body);

beforeEach(async () => {
  vi.clearAllMocks();
  ws = await mkdtemp(path.join(tmpdir(), 'node-deps-'));
  await put('package.json', PKG);
  await put('pnpm-lock.yaml', LOCK);
  m.ensureAppServing.mockResolvedValue({ mode: 'none', url: null });
  m.ensureBrowsers.mockResolvedValue({ attempted: true, ok: true, note: null });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(ws, { recursive: true, force: true });
});

const isInstall = (o: { argv: string[] }) => o.argv.at(-1) === 'install';
const installs = () => m.run.mock.calls.filter((c) => isInstall(c[1]));
/** The sandbox: an install creates node_modules and exits as told, a check exits 0. */
function sandbox(
  install: { exitCode?: number; output?: string; write?: () => Promise<void> } = {},
) {
  m.run.mockImplementation(async (_c: unknown, o: { argv: string[] }) => {
    if (!isInstall(o)) return { ran: true, exitCode: 0, output: 'ok' };
    await mkdir(path.join(ws, 'node_modules', '.bin'), { recursive: true });
    await install.write?.();
    return { ran: true, exitCode: install.exitCode ?? 0, output: install.output ?? 'done' };
  });
}

const pm = (script: string) => buildVerifyCommand({ runner: 'pm', pm: 'pnpm', script }, false)!;

async function verify(slots: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const detected = {
    workspacePath: ws,
    ddevMode: false,
    testFramework: null,
    test: null,
    lint: null,
    typecheck: null,
    ...slots,
    ...over,
  };
  const out = await phase5VerifyStep.apply(ctx, {
    detected,
    formValues: { runTest: true, runLint: true, runTypecheck: true },
    iteration: 0,
    previousIterations: [],
  } as never);
  return { out, detected };
}

const ALL = () => ({ test: pm('test'), lint: pm('lint'), typecheck: pm('typecheck') });

describe('08 verify: dependencies before the checks', () => {
  it('installs once, before the checks, with the default store', async () => {
    sandbox();
    await verify(ALL());
    expect(installs()).toHaveLength(1);
    expect(m.run.mock.calls[0]![1].argv).toEqual(['pnpm', 'install']);
    expect(m.run.mock.calls[0]![1].timeoutMs).toBe(m.run.mock.calls[1]![1].timeoutMs);
    expect(m.run).toHaveBeenCalledTimes(4);
    expect(await exists('node_modules')).toBe(true);
  });

  it('keeps what the install writes out of git in a task worktree', async () => {
    const git = (cwd: string, ...args: string[]) =>
      exec(
        'git',
        [
          '-c',
          'core.excludesFile=',
          '-c',
          'user.name=T',
          '-c',
          'user.email=t@haive.local',
          ...args,
        ],
        { cwd },
      );
    await git(ws, 'init', '-b', 'main');
    await put('.gitignore', 'dist\n');
    await git(ws, 'add', '-A');
    await git(ws, 'commit', '-m', 'initial');
    const wt = path.join(ws, '.haive', 'worktrees', 't');
    await git(ws, 'worktree', 'add', '-b', 'task', wt);
    m.run.mockImplementation(async (_c: unknown, o: { argv: string[] }) => {
      if (isInstall(o)) {
        for (const rel of [
          'node_modules/x/index.js',
          'packages/a/node_modules/y.js',
          '.pnpm-store/v10/z',
        ]) {
          await mkdir(path.dirname(path.join(wt, rel)), { recursive: true });
          await writeFile(path.join(wt, rel), 'x\n');
        }
      }
      return { ran: true, exitCode: 0, output: 'ok' };
    });

    await verify(ALL(), { workspacePath: wt });

    expect(installs()).toHaveLength(1);
    expect((await git(wt, 'status', '--porcelain', '-uall')).stdout).toBe('');
  });

  it('creates no .git in a workspace that has none', async () => {
    sandbox();
    await verify(ALL());
    expect(installs()).toHaveLength(1);
    expect(await exists('.git')).toBe(false);
  });

  it('installs for a declared command too', async () => {
    sandbox();
    await verify({ test: buildDeclaredCommand('turbo test', false) });
    expect(installs()).toHaveLength(1);
  });

  it.each([
    ['node_modules exists', () => mkdir(path.join(ws, 'node_modules'))],
    ['node_modules is a dangling link', () => symlink('/nowhere', path.join(ws, 'node_modules'))],
    ['.pnp.cjs exists', () => put('.pnp.cjs', '')],
    ['.pnp.js exists', () => put('.pnp.js', '')],
    ['there is no lockfile', () => rm(path.join(ws, 'pnpm-lock.yaml'))],
    ['there is no package.json', () => rm(path.join(ws, 'package.json'))],
  ])('does not install when %s', async (_n, arrange) => {
    await arrange();
    sandbox();
    await verify(ALL());
    expect(installs()).toHaveLength(0);
    expect(m.run).toHaveBeenCalledTimes(3);
  });

  it('does not install for composer and phpunit slots only', async () => {
    sandbox();
    await verify({
      test: buildVerifyCommand({ runner: 'phpunit' }, false),
      typecheck: buildVerifyCommand({ runner: 'composer', script: 'stan' }, false),
    });
    expect(installs()).toHaveLength(0);
  });

  it('reports the Node checks as not run when the install fails, and runs the others', async () => {
    sandbox({ exitCode: 1, output: 'ERR_PNPM_FETCH_404 boom' });
    const { out, detected } = await verify({
      test: pm('test'),
      lint: pm('lint'),
      typecheck: buildVerifyCommand({ runner: 'composer', script: 'stan' }, false),
    });
    const note = 'dependency install failed (pnpm install, exit 1), so this check was not run';
    expect(out.test).toEqual({
      ran: false,
      passed: false,
      command: 'pnpm run test',
      output: 'ERR_PNPM_FETCH_404 boom',
      note,
    });
    expect(out.lint.note).toBe(note);
    expect(out.typecheck).toMatchObject({ ran: true, passed: true });
    expect(m.run).toHaveBeenCalledTimes(2);
    expect(out.passed).toBe(true);
    expect(phase5VerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(out.degradedNote!.split(note)).toHaveLength(2);
    expect(out.degradedNote).toContain('ERR_PNPM_FETCH_404 boom');
    expect(out.degradedNote).toContain('`pnpm install` (exit 1)');
    expect(await exists('node_modules')).toBe(false);

    const canonical = canonicalCheckResult(CHECK_RESULT_ROLES.verify, out, detected)!;
    expect(canonical.resultStatus).toBe('incomplete');
    const stamp = buildVerificationStamp({
      round: 0,
      build: null,
      verify: {
        stepId: '08-phase-5-verify',
        round: 0,
        status: 'done',
        output: canonical,
        detect: detected,
      },
      testManagement: null,
      validation: null,
      browser: null,
      review: null,
      qa: null,
      gate2: null,
      freshness: [],
    });
    expect(stamp.checks.tests).toBe('not_run');
    expect(stamp.checks.lint).toBe('not_run');
    const form = gate2VerifyApprovalStep.form!(
      {} as never,
      {
        verify: out,
        allPassed: out.passed,
        validation: null,
        testManagement: null,
        browser: null,
        codeReview: null,
        codeAudit: null,
        adversarial: null,
        liveBrowser: null,
        runtimeSmoke: null,
      } as never,
    )!;
    const decision = form.fields.find((f) => f.id === 'decision') as { default?: string };
    expect(decision.default).toBe('reject');
  });

  it('treats an install that could not run as failed', async () => {
    m.run.mockImplementation(async () => ({ ran: false, note: 'not run: no slot' }));
    const { out } = await verify(ALL());
    expect(m.run).toHaveBeenCalledTimes(1);
    expect(out.test).toMatchObject({ ran: false });
    expect(out.test.note).toContain('not run: no slot');
  });

  it('removes node_modules and restores the tree when the install is cancelled', async () => {
    sandbox({
      write: async () => {
        await put('pnpm-lock.yaml', 'half');
        throw new Error('cancelled');
      },
    });
    await expect(verify(ALL())).rejects.toThrow('cancelled');
    expect(await exists('node_modules')).toBe(false);
    expect(await file('pnpm-lock.yaml')).toBe(LOCK);
  });

  it.each([0, 1])('puts the tree files back after an install exiting %d', async (exitCode) => {
    await put('package-lock.json', '{}');
    sandbox({
      exitCode,
      write: async () => {
        await put('pnpm-lock.yaml', 'rewritten');
        await put('package.json', '{}');
        await put('pnpm-workspace.yaml', 'allowBuilds: {}\n');
        await rm(path.join(ws, 'package-lock.json'));
      },
    });
    await verify(ALL());
    expect(await file('pnpm-lock.yaml')).toBe(LOCK);
    expect(await file('package.json')).toBe(PKG);
    expect(await file('package-lock.json')).toBe('{}');
    expect(await exists('pnpm-workspace.yaml')).toBe(false);
    expect(await exists('node_modules')).toBe(exitCode === 0);
  });

  const yarnRepo = async () => {
    await rm(path.join(ws, 'pnpm-lock.yaml'));
    await put('yarn.lock', '');
  };

  it('keeps a Yarn host install inside the workspace, under the same label', async () => {
    await yarnRepo();
    sandbox({ exitCode: 1 });
    const { out } = await verify({ test: pm('test') });
    expect(installs()[0]![1].argv).toEqual(['yarn', 'install']);
    expect(installs()[0]![1].env).toEqual({ YARN_ENABLE_GLOBAL_CACHE: 'false' });
    expect(out.test.note).toContain('(yarn install, exit 1)');
  });

  it('keeps the Yarn artefacts out of git', async () => {
    await yarnRepo();
    await mkdir(path.join(ws, '.git'));
    sandbox();
    await verify(ALL());
    const excluded = (await file('.git/info/exclude')).split('\n');
    expect(excluded).toEqual(
      expect.arrayContaining([
        '.yarn/cache',
        '.yarn/unplugged',
        '.yarn/install-state.gz',
        '.pnp.cjs',
        '.pnp.loader.mjs',
      ]),
    );
  });

  it.each([0, 1])('keeps the PnP loaders only of an install exiting %d', async (exitCode) => {
    await yarnRepo();
    const loaders = ['.pnp.cjs', '.pnp.js', '.pnp.loader.mjs'];
    sandbox({
      exitCode,
      write: async () => {
        for (const name of loaders) await put(name, 'new');
      },
    });
    await verify(ALL());
    for (const name of loaders) expect(await exists(name)).toBe(exitCode === 0);
  });

  it('never removes a loader that was there before a failed install', async () => {
    await yarnRepo();
    await put('.pnp.loader.mjs', 'committed');
    sandbox({ exitCode: 1 });
    await verify(ALL());
    expect(await file('.pnp.loader.mjs')).toBe('committed');
  });

  it.each([
    ['bun.lock', 'bun'],
    ['npm-shrinkwrap.json', 'npm'],
  ])('installs for a %s lockfile with %s', async (lockfile, tool) => {
    await rm(path.join(ws, 'pnpm-lock.yaml'));
    await put(lockfile, '{}');
    sandbox();
    await verify(ALL());
    expect(installs().map((c) => c[1].argv)).toEqual([[tool, 'install']]);
  });

  it('leaves an entry that is not a regular file alone', async () => {
    await symlink('package.json', path.join(ws, 'yarn.lock'));
    await rm(path.join(ws, 'pnpm-lock.yaml'));
    await put('package-lock.json', '{}');
    sandbox({
      write: async () => {
        await rm(path.join(ws, 'yarn.lock'));
        await put('yarn.lock', 'written by the install');
        await mkdir(path.join(ws, 'bun.lock'));
      },
    });
    await verify(ALL());
    expect(installs()).toHaveLength(1);
    expect(await file('yarn.lock')).toBe('written by the install');
    expect(await exists('bun.lock')).toBe(true);
  });
});

describe('08 verify: a killed run', () => {
  it('is not run on the host', async () => {
    await mkdir(path.join(ws, 'node_modules'));
    m.run.mockResolvedValue({ ran: true, exitCode: 137, output: 'Killed' });
    const { out, detected } = await verify({ typecheck: pm('typecheck') });
    expect(out.typecheck).toMatchObject({
      ran: false,
      passed: false,
      note: 'pnpm run typecheck was killed (exit 137, usually out of memory) — not run',
    });
    expect(out.passed).toBe(true);
    expect(phase5VerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(canonicalCheckResult(CHECK_RESULT_ROLES.verify, out, detected)!.resultStatus).not.toBe(
      'passed',
    );
  });

  // MEASURED (T858, 2026-12-24): the worker's typecheck reached Node's heap limit in the sandbox
  // and pnpm reported exit 134; the fix round it opened could change nothing.
  it('is not run on the host when Node aborts at its heap limit', async () => {
    await mkdir(path.join(ws, 'node_modules'));
    m.run.mockResolvedValue({
      ran: true,
      exitCode: 134,
      output: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    });
    const { out, detected } = await verify({ typecheck: pm('typecheck') });
    expect(out.typecheck).toMatchObject({
      ran: false,
      passed: false,
      note: "pnpm run typecheck aborted (exit 134, usually Node's heap limit) — not run",
    });
    expect(phase5VerifyStep.fixLoop!.evaluate(out)).toBeNull();
    expect(canonicalCheckResult(CHECK_RESULT_ROLES.verify, out, detected)!.resultStatus).not.toBe(
      'passed',
    );
  });

  it('is not run on DDEV when Node aborts, however late in its budget', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    m.ensureAppServing.mockResolvedValue({
      mode: 'ddev',
      url: null,
      handle: { container: 'c', projectDir: '/p' },
    });
    m.ddevExec.mockImplementation(async (_h: unknown, args: string) => {
      if (args.includes('curl')) return { exitCode: 0, output: 'HAIVE_HTTP_CODE=200' };
      vi.advanceTimersByTime(595_000);
      return { exitCode: 134, output: 'Aborted (core dumped)' };
    });
    await mkdir(path.join(ws, 'node_modules'));
    const test = buildVerifyCommand({ runner: 'phpunit' }, true)!;
    const { out } = await verify({ test }, { ddevMode: true });
    expect(out.test.ran).toBe(false);
    expect(phase5VerifyStep.fixLoop!.evaluate(out)).toBeNull();
  });

  it('keeps a host timeout as a failure', async () => {
    await mkdir(path.join(ws, 'node_modules'));
    m.run.mockResolvedValue({ ran: true, exitCode: 1, output: '[timed out after 600s]' });
    const { out } = await verify({ typecheck: pm('typecheck') });
    expect(out.typecheck).toMatchObject({ ran: true, passed: false });
  });

  it.each([
    ['early in its budget', 1_000, false],
    ['at the deadline kill', 595_000, true],
  ])('on DDEV %s: ran is %s', async (_n, elapsed, ran) => {
    vi.useFakeTimers({ toFake: ['performance'] });
    m.ensureAppServing.mockResolvedValue({
      mode: 'ddev',
      url: null,
      handle: { container: 'c', projectDir: '/p' },
    });
    m.ddevExec.mockImplementation(async (_h: unknown, args: string) => {
      if (args.includes('curl')) return { exitCode: 0, output: 'HAIVE_HTTP_CODE=200' };
      vi.advanceTimersByTime(elapsed);
      return { exitCode: 137, output: 'Killed' };
    });
    await mkdir(path.join(ws, 'node_modules'));
    const test = buildVerifyCommand({ runner: 'phpunit' }, true)!;
    const { out } = await verify({ test }, { ddevMode: true });
    expect(out.test.ran).toBe(ran);
    expect(out.passed).toBe(!ran);
  });

  it('builds the DDEV install behind the package-manager guard', async () => {
    m.ensureAppServing.mockResolvedValue({
      mode: 'ddev',
      url: null,
      handle: { container: 'c', projectDir: '/p' },
    });
    m.ddevExec.mockResolvedValue({ exitCode: 0, output: 'HAIVE_HTTP_CODE=200' });
    const test = buildVerifyCommand({ runner: 'pm', pm: 'pnpm', script: 'test' }, true)!;
    await verify({ test }, { ddevMode: true });
    const first = m.ddevExec.mock.calls[0]![1] as string;
    expect(first).toMatch(/^exec sh -c .*exit 199.* sh pnpm install$/);
    expect(m.run).not.toHaveBeenCalled();
  });
});

describe('08b test management: dependencies before the selective run', () => {
  async function manage(over: Record<string, unknown> = {}, iteration = 0) {
    return testManagementStep.apply(ctx, {
      detected: {
        workspacePath: ws,
        sandboxWorktreePath: '/ws',
        frameworks: ['vitest'],
        primary: 'vitest',
        frameworkRoots: { vitest: '', playwright: '' },
        testDirs: ['tests'],
        ddev: false,
        ddevPlaywrightAddon: false,
        repoSubpath: 'sub',
        spec: '',
        implementationFiles: { files: [], total: 0, truncated: false },
        planImpact: '',
        ...over,
      },
      formValues: { action: 'manage', runTests: true },
      iteration,
      previousIterations: [],
      llmOutput: {
        tests_created: ['tests/a.spec.ts'],
        tests_updated: [],
        tests_deleted: [],
        notes: '',
      },
    } as never);
  }

  it('installs once, before the run', async () => {
    sandbox();
    const out = await manage();
    expect(m.run.mock.calls.map((c) => c[1].argv[1])).toEqual(['install', 'vitest']);
    expect(out.testsPassed).toBe(true);
  });

  it('neither runs nor probes when the install fails', async () => {
    sandbox({ exitCode: 1, output: 'boom' });
    const out = await manage({}, 1);
    expect(m.run).toHaveBeenCalledTimes(1);
    expect(out.testRun).toMatchObject({ ran: false, passed: false, output: 'boom' });
    expect(out.testsPassed).toBeNull();
    expect(out.degradedNote).toContain('dependency install failed (pnpm install, exit 1)');
    expect(out.degradedNote).toContain('NOT known to be green');
    expect(testManagementStep.fixLoop!.evaluate(out)).toBeNull();
  });

  it('provisions no browser when the install fails', async () => {
    m.ddevExec.mockResolvedValue({ exitCode: 1, output: 'boom' });
    await manage({ ddev: true, primary: 'playwright', frameworks: ['playwright'] });
    expect(m.ddevExec).toHaveBeenCalledTimes(1);
    expect(m.ensureBrowsers).not.toHaveBeenCalled();
  });

  it('reads a killed run as not run, with no enumerate probe', async () => {
    await mkdir(path.join(ws, 'node_modules'));
    m.run.mockResolvedValue({ ran: true, exitCode: 137, output: 'Killed' });
    const out = await manage({ primary: 'playwright', frameworks: ['playwright'] }, 1);
    expect(m.run).toHaveBeenCalledTimes(1);
    expect(out.testRun).toMatchObject({ ran: false });
    expect(out.testsPassed).toBeNull();
    expect(out.degradedNote).toContain('exit 137');
    expect(out.degradedNote).toContain('NOT known to be green');
  });

  it('keeps a DDEV run killed at the deadline as a failure', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    await mkdir(path.join(ws, 'node_modules'));
    m.ddevExec.mockImplementation(async () => {
      vi.advanceTimersByTime(595_000);
      return { exitCode: 137, output: 'Killed' };
    });
    const out = await manage({ ddev: true });
    expect(out.testRun).toMatchObject({ ran: true, passed: false });
    expect(out.testsPassed).toBe(false);
  });
});
