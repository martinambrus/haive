import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  run: vi.fn(),
  ddevExec: vi.fn(),
  ensureBrowsers: vi.fn(),
  killStale: vi.fn(),
}));

vi.mock('./_validation-snapshot.js', async (original) => ({
  ...(await original<typeof import('./_validation-snapshot.js')>()),
  readValidationSnapshot: vi.fn(async () => ({})),
}));
import { readValidationSnapshot } from './_validation-snapshot.js';

vi.mock('../../../sandbox/step-command.js', () => ({ runStepCommandInSandbox: m.run }));
vi.mock('./_app-runtime.js', () => ({
  ensureAppServing: vi.fn(),
  withDdevProgress: <T>(_c: unknown, _l: string, run: (onLine: () => void) => T) => run(() => {}),
}));
vi.mock('../../../sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-runner.js')>()),
  ddevExec: m.ddevExec,
}));
vi.mock('../../../sandbox/ddev-playwright.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/ddev-playwright.js')>()),
  ensureDdevPlaywrightBrowsers: m.ensureBrowsers,
  killStalePlaywrightRuns: m.killStale,
}));

import { scanTestInfra, testManagementStep } from './08b-test-management.js';
import * as reruns from './_test-rerun.js';
import { classifyTestEnvFailure } from './_test-env-guard.js';
import { code, codeBlock } from '../../markdown-literal.js';

const ctx = {
  taskId: 'aaaaaaaa-0000-4000-8000-000000000001',
  logger: { info: vi.fn(), warn: vi.fn() },
  emitProgress: vi.fn(async () => {}),
} as never;

let ws = '';
const put = async (rel: string, body = '') => {
  await mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
  await writeFile(path.join(ws, rel), body);
};
const pkg = (test: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ scripts: { test }, ...extra });

beforeEach(async () => {
  vi.clearAllMocks();
  ws = await mkdtemp(path.join(tmpdir(), 'runner-per-file-'));
  await mkdir(path.join(ws, 'node_modules'));
  m.run.mockResolvedValue({ ran: true, exitCode: 0, output: 'ok' });
  m.ddevExec.mockResolvedValue({ exitCode: 0, output: 'ok' });
  m.ensureBrowsers.mockResolvedValue({ attempted: true, ok: true, note: null });
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

async function apply(
  reported: string[],
  {
    iteration = 0,
    previousIterations = [],
    ...over
  }: Record<string, unknown> & { iteration?: number } = {},
) {
  const infra = await scanTestInfra(ws);
  return testManagementStep.apply(ctx, {
    detected: {
      workspacePath: ws,
      sandboxWorktreePath: '/ws',
      frameworks: infra.frameworks,
      primary: infra.primary,
      frameworkRoots: infra.roots,
      testDirs: infra.testDirs,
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
    previousIterations,
    llmOutput: { tests_created: reported, tests_updated: [], tests_deleted: [], notes: '' },
  } as never);
}
const calls = () => m.run.mock.calls.map((c) => [c[1].cwdRel, c[1].argv.join(' ')]);

/** Haive's own shape: one root playwright config, packages that only name vitest in a script. */
async function haive() {
  await put('package.json', pkg('turbo test'));
  await put('playwright.config.ts');
  await put('tests/e2e/login.spec.ts', "import { test } from '@playwright/test';\n");
  await put('packages/api/package.json', pkg('tsc && vitest run'));
  await put('packages/api/test/a.test.ts', "import {\n  it,\n} from 'vitest';\n");
  await put('packages/web/package.json', pkg('vitest run'));
  await put('packages/web/vitest.config.ts');
  await put('packages/web/src/b.test.tsx', "import { it } from 'vitest';\n");
  await put('packages/web/e2e/c.spec.ts', "import { test } from '@playwright/test';\n");
}

describe('08b: the runner is picked per changed test file', () => {
  it('builds one command per runner and directory on a Haive-shaped repo', async () => {
    await haive();
    const out = await apply([
      'packages/api/test/a.test.ts',
      'packages/web/src/b.test.tsx',
      'packages/web/e2e/c.spec.ts',
      'tests/e2e/login.spec.ts',
    ]);
    expect(calls()).toEqual([
      ['packages/api', 'npx vitest run test/a.test.ts'],
      ['packages/web', 'npx vitest run src/b.test.tsx'],
      ['', 'npx playwright test packages/web/e2e/c.spec.ts tests/e2e/login.spec.ts'],
    ]);
    expect(out.testsPassed).toBe(true);
    expect(out.testRun).toMatchObject({ ran: true, passed: true });
    expect(out.testRun!.command).toContain('(cd packages/api && npx vitest run test/a.test.ts)');
    expect(out.testRun!.command).toContain('(cd packages/web && npx vitest run src/b.test.tsx)');
    expect(out.testRun!.output).toContain('npx playwright test');
  });

  it('shows one group outside the root as cd', async () => {
    await haive();
    const out = await apply(['packages/api/test/a.test.ts']);
    expect(out.testRun!.command).toBe('cd packages/api && npx vitest run test/a.test.ts');
  });

  it('takes the first declared runner when the file imports none', async () => {
    await haive();
    await put('packages/api/test/n.test.ts', '// no import\n');
    await apply(['packages/api/test/n.test.ts']);
    expect(calls()).toEqual([['packages/api', 'npx vitest run test/n.test.ts']]);
  });

  it('reads a jest key as a config of the directory, and a dependency as nothing', async () => {
    await put('package.json', pkg('turbo test'));
    await put('playwright.config.ts');
    await put('a/package.json', JSON.stringify({ jest: {} }));
    await put('a/x.test.js');
    await put('b/package.json', JSON.stringify({ devDependencies: { vitest: '1' } }));
    await put('b/y.test.js');
    await apply(['a/x.test.js', 'b/y.test.js']);
    expect(calls()).toEqual([
      ['a', 'npx jest x.test.js'],
      ['', 'npx playwright test b/y.test.js'],
    ]);
  });

  it.each([
    ['vitest.config.ts', 'vitest', 'npx vitest run'],
    ['playwright.config.ts', 'playwright', 'npx playwright test'],
  ])('builds the same command as before with a single root %s', async (config, runner, head) => {
    await put('package.json', pkg(`${runner} run`));
    await put(config);
    await put('lib/package.json', pkg(`${runner} run`));
    await put('lib/a.test.ts');
    await put('tests/b.test.ts', `import { x } from '${runner}';\n`);
    const out = await apply(['lib/a.test.ts', 'tests/b.test.ts']);
    expect(calls()).toEqual([['', `${head} lib/a.test.ts tests/b.test.ts`]]);
    expect(out.testRun!.command).toBe(`${head} lib/a.test.ts tests/b.test.ts`);
    expect(out.testRun!.output).toBe('ok');
  });

  it('gives an import-less file to jest, not to the playwright config beside it', async () => {
    await put('a/package.json', pkg('jest'));
    await put('a/jest.config.js');
    await put('a/playwright.config.ts');
    await put('a/x.test.js', "describe('x', () => {});\n");
    await apply(['a/x.test.js']);
    expect(calls()).toEqual([['a', 'npx jest x.test.js']]);
  });

  it.each([
    "import { test } from './fixtures';\n",
    "import { expect, test as it } from '../fixtures';\n",
    "const { test, expect } = require('./fixtures');\n",
  ])('gives a file with its own test binding to playwright: %j', async (source) => {
    await haive();
    await put('packages/web/vitest.config.ts');
    await put('packages/web/e2e/d.spec.ts', source);
    await apply(['packages/web/e2e/d.spec.ts']);
    expect(calls()).toEqual([['', 'npx playwright test packages/web/e2e/d.spec.ts']]);
  });

  it('does not count an import type as the runner', async () => {
    await put('a/package.json', pkg('vitest run'));
    await put('a/vitest.config.ts');
    await put('a/playwright.config.ts');
    await put(
      'a/x.test.ts',
      "import type { Page } from '@playwright/test';\nimport { it } from 'vitest';\n",
    );
    await apply(['a/x.test.ts']);
    expect(calls()).toEqual([['a', 'npx vitest run x.test.ts']]);
  });

  it('gives an own test binding to playwright where both are declared', async () => {
    await put('a/package.json', pkg('vitest run'));
    await put('a/vitest.config.ts');
    await put('a/playwright.config.ts');
    await put('a/x.spec.ts', "import { test } from './fixtures';\n");
    await apply(['a/x.spec.ts']);
    expect(calls()).toEqual([['a', 'npx playwright test x.spec.ts']]);
  });

  it.each([
    ["import * as pw from '@playwright/test';\n", 'npx playwright test x.spec.ts'],
    ["import vitest, { it } from 'vitest';\n", 'npx vitest run x.spec.ts'],
  ])('reads a namespace or default import where both are declared: %j', async (source, cmd) => {
    await put('a/package.json', pkg('vitest run'));
    await put('a/vitest.config.ts');
    await put('a/playwright.config.ts');
    await put('a/x.spec.ts', source);
    await apply(['a/x.spec.ts']);
    expect(calls()).toEqual([['a', cmd]]);
  });

  it.each([
    [
      "import { type Page } from '@playwright/test';\nimport { it } from 'vitest';\n",
      'npx vitest run x.spec.ts',
    ],
    ["import { type Page, test } from '@playwright/test';\n", 'npx playwright test x.spec.ts'],
  ])('passes over an import of types only where both are declared: %j', async (source, cmd) => {
    await put('a/package.json', pkg('vitest run'));
    await put('a/vitest.config.ts');
    await put('a/playwright.config.ts');
    await put('a/x.spec.ts', source);
    await apply(['a/x.spec.ts']);
    expect(calls()).toEqual([['a', cmd]]);
  });

  // The file is repository-written and the worker is shared: a slow match stops every task. A
  // backtracking pattern does not finish this input within the test timeout.
  it('stays linear on a test file of unclosed destructurings', async () => {
    await put('a/package.json', pkg('vitest run'));
    await put('a/x.test.ts', 'let {test\n'.repeat(Math.ceil((16 * 1024) / 10)));
    await apply(['a/x.test.ts']);
    expect(calls()).toEqual([['a', 'npx vitest run x.test.ts']]);
  });

  it('provisions the addon browsers in the directory of the repository config', async () => {
    await put('test-playwright/playwright.config.ts');
    await put('test-playwright/tests/a.spec.ts', "import { test } from '@playwright/test';\n");
    await apply(['test-playwright/tests/a.spec.ts'], { ddev: true, ddevPlaywrightAddon: true });
    expect(m.ensureBrowsers.mock.calls.map((c) => c[1])).toEqual(['test-playwright']);
  });

  const two = ['packages/api/test/a.test.ts', 'packages/web/src/b.test.tsx'];

  it('is false when one group fails, with its output first', async () => {
    await haive();
    m.run
      .mockResolvedValueOnce({ ran: true, exitCode: 0, output: 'api green' })
      .mockResolvedValueOnce({ ran: true, exitCode: 1, output: 'web red' });
    const out = await apply(two);
    expect(out.testsPassed).toBe(false);
    expect(out.testRun).toMatchObject({ ran: true, passed: false });
    const text = out.testRun!.output;
    expect(text.indexOf('web red')).toBeLessThan(text.indexOf('api green'));
  });

  it('is null when one group did not run and none failed, and names it', async () => {
    await haive();
    m.run
      .mockResolvedValueOnce({ ran: true, exitCode: 0, output: 'ok' })
      .mockResolvedValueOnce({ ran: false, note: 'not run: no slot' });
    const out = await apply(two);
    expect(out.testsPassed).toBeNull();
    expect(out.testRun).toMatchObject({ ran: true, passed: false });
    expect(out.degradedNote).toContain('packages/web');
    expect(out.degradedNote).toContain('not run: no slot');
  });

  it('still runs a group that needs no Node when the install fails', async () => {
    await haive();
    await put('pnpm-lock.yaml');
    await rm(path.join(ws, 'node_modules'), { recursive: true });
    await put('py/test_x.py');
    m.run.mockImplementation(async (_c: unknown, o: { argv: string[] }) =>
      o.argv[1] === 'install'
        ? { ran: true, exitCode: 1, output: 'boom' }
        : { ran: true, exitCode: 0, output: 'ok' },
    );
    const out = await apply(['packages/api/test/a.test.ts', 'py/test_x.py'], {
      primary: 'pytest',
      frameworkRoots: { pytest: '' },
    });
    expect(calls().map((c) => c[1])).toEqual(['pnpm install', 'pytest py/test_x.py']);
    expect(out.testsPassed).toBeNull();
    expect(out.degradedNote).toContain('dependency install failed');
    expect(out.degradedNote).toContain('packages/api');
  });

  it('provisions each playwright directory on ddev and sweeps stale runs once', async () => {
    await put('package.json', pkg('turbo test'));
    await put('a/playwright.config.ts');
    await put('a/x.spec.ts');
    await put('b/playwright.config.ts');
    await put('b/y.spec.ts');
    await apply(['a/x.spec.ts', 'b/y.spec.ts'], {
      primary: 'playwright',
      frameworkRoots: { playwright: 'a' },
      ddev: true,
    });
    expect(m.ensureBrowsers.mock.calls.map((c) => c[1])).toEqual(['a', 'b']);
    expect(m.killStale).toHaveBeenCalledTimes(1);
    expect(m.ddevExec).toHaveBeenCalledTimes(2);
  });
});

const WEB_SERVER_LINES = [
  'Error: Process from config.webServer was not able to start. Exit code: 3',
  'Error: Timed out waiting 1500ms from config.webServer.',
  'Error: Process from config.webServer exited early.',
  'Error: http://localhost:3000 is already used, make sure that nothing is running on the port/url or set reuseExistingServer:true in config.webServer.',
  'Error: Process from projects[chromium].webServer exited early.',
];

describe('a web server that cannot start is not a test failure', () => {
  const spec = async () => {
    await put('playwright.config.ts');
    await put('tests/a.spec.ts');
  };

  it.each(WEB_SERVER_LINES)('08b reports not run: %s', async (line) => {
    await spec();
    m.run.mockResolvedValue({
      ran: true,
      exitCode: 1,
      output: `[WebServer] x\n\u001b[31m${line}\u001b[39m\n`,
    });
    const out = await apply(['tests/a.spec.ts']);
    expect(out.testRun).toMatchObject({ ran: false, passed: false });
    expect(out.testsPassed).toBeNull();
    expect(out.degradedNote).toContain(line);
    expect(out.degradedNote).not.toContain('Repair with');
    expect(out.degradedNote).toContain('no fix round was started');
    expect(out.degradedNote).toContain('Check that the change still lets the app start.');
  });

  it.each([
    [`${WEB_SERVER_LINES[0]}\n\n  1 failed\n`],
    [`${WEB_SERVER_LINES[0]}\n  2 did not run\n`],
    ['Error: config.webServer.command cannot be empty\n'],
    ['  Error: expected config.webServer to be set\n'],
  ])('stays a failure: %j', async (output) => {
    await spec();
    m.run.mockResolvedValue({ ran: true, exitCode: 1, output });
    const out = await apply(['tests/a.spec.ts']);
    expect(out.testsPassed).toBe(false);
    expect(classifyTestEnvFailure('playwright', output)).toBeNull();
  });
});

// Test output is not capped. A backtracking pattern does not finish this input within the test timeout.
it('stays linear on an error line of unclosed project labels', () => {
  const output = `Error: ${'projects['.repeat(30_000)}`;
  expect(classifyTestEnvFailure('playwright', output)).toBeNull();
});

describe('08b: the not-run note shows data as literal markdown', () => {
  const FILE = 'packages/api/test/__init__.test.ts';
  const HOSTILE = 'not run: __init__.py a_b*c* <tok> back`tick\nnext';
  const HOSTILE_LINE = 'not run: __init__.py a_b*c* <tok> back`tick next';
  const repo = async () => {
    await haive();
    await put(FILE, "import { it } from 'vitest';\n");
  };
  const command = 'cd packages/api && npx vitest run test/__init__.test.ts';

  it('fences the root of a project the files are outside of', async () => {
    await put('py/test_x.py');
    const out = await apply(['py/test_x.py'], {
      primary: 'pytest',
      frameworkRoots: { pytest: 'a_b*c*' },
    });
    expect(out.degradedNote).toContain('project root (`a_b*c*/`)');
  });

  it('fences the reason a run was not started', async () => {
    await repo();
    m.run.mockResolvedValue({ ran: false, note: HOSTILE });
    const out = await apply([FILE]);
    expect(out.degradedNote).toContain(`could not be run (${code(HOSTILE_LINE)}).`);
    expect(out.testRun!.output).toBe(HOSTILE);
  });

  it('fences the command of a killed run', async () => {
    await repo();
    m.run.mockResolvedValue({ ran: true, exitCode: 137, output: 'x' });
    const out = await apply([FILE]);
    expect(out.degradedNote).toContain(`${code(command)} was killed`);
  });

  it('fences the dependency failure that blocked a run', async () => {
    await repo();
    await put('pnpm-lock.yaml');
    await rm(path.join(ws, 'node_modules'), { recursive: true });
    m.run.mockResolvedValue({ ran: true, exitCode: 1, output: 'boom __init__.py' });
    const out = await apply([FILE]);
    expect(out.degradedNote).toMatch(
      /could not be run: `dependency install failed [^`\n]*`\. They were/,
    );
    expect(out.degradedNote).toContain(codeBlock('boom __init__.py'));
  });

  it('fences the command, repair, output and provisioning note of a blocked run', async () => {
    await put('playwright.config.ts');
    await put('tests/__init__.spec.ts');
    const output = "browserType.launch: Executable doesn't exist at /x\n```\n<tok> a_b*c*";
    m.ensureBrowsers.mockResolvedValue({ attempted: true, ok: false, note: 'no __net__\n<tok>' });
    m.ddevExec.mockResolvedValue({ exitCode: 1, output });
    const out = await apply(['tests/__init__.spec.ts'], { ddev: true });
    expect(out.degradedNote).toContain(`Run: ${code(out.testRun!.command)}`);
    expect(out.degradedNote).toContain(
      `Repair with:\n\n${codeBlock('ddev exec npx playwright install --with-deps')}\n\n`,
    );
    expect(out.degradedNote).toContain(`\n\n${codeBlock(output)}`);
    expect(out.degradedNote).toContain(codeBlock('no __net__\n<tok>'));
    expect(out.testRun!.output).toBe(output);
  });

  it('fences both commands and the output of a run that enumerates nothing', async () => {
    await haive();
    m.run
      .mockResolvedValueOnce({ ran: true, exitCode: 1, output: 'boom' })
      .mockResolvedValueOnce({ ran: true, exitCode: 1, output: 'no __init__.py\n<tok>' });
    const out = await apply(['tests/e2e/login.spec.ts'], { iteration: 1 });
    expect(out.degradedNote).toContain(
      `\n\nRun: ${code('npx playwright test tests/e2e/login.spec.ts')}\n\nEnumerate: \``,
    );
    expect(out.degradedNote).toContain(codeBlock('no __init__.py\n<tok>'));
  });

  it('fences the group labels and a skipped group output', async () => {
    await repo();
    await put('py/test_x.py');
    m.run
      .mockResolvedValueOnce({ ran: true, exitCode: 0, output: 'ok' })
      .mockResolvedValueOnce({ ran: false, note: HOSTILE });
    const out = await apply([FILE, 'py/test_x.py'], {
      primary: 'pytest',
      frameworkRoots: { pytest: '' },
    });
    expect(out.degradedNote).toContain(
      `${code('pytest in the workspace root (py/test_x.py)')}:\n\n`,
    );
  });
});

describe('failure rerun in a selective group', () => {
  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'refuses a DDEV host interruption after the 08b summary (%j)',
    async (interruption) => {
      await put('jest.config.js');
      m.ddevExec.mockResolvedValueOnce({
        exitCode: 1,
        ...interruption,
        output:
          'FAIL a.test.js\n  ● price\nTest Suites: 1 failed, 1 total\nTests: 1 failed, 1 total',
      });
      const out = await apply(['a.test.js'], { ddev: true });
      expect(out).toMatchObject({
        testsPassed: false,
        testReruns: [
          { classification: 'inconclusive', reason: expect.stringMatching(/timed out|signal/i) },
        ],
      });
      expect(m.ddevExec).toHaveBeenCalledOnce();
    },
  );

  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'does not pass an 08b group that exits 0 after a DDEV host interruption (%j)',
    async (interruption) => {
      await put('jest.config.js');
      m.ddevExec.mockResolvedValueOnce({
        exitCode: 0,
        ...interruption,
        output: 'PASS a.test.js\nTest Suites: 1 passed, 1 total\nTests: 1 passed, 1 total',
      });
      const out = await apply(['a.test.js'], { ddev: true });
      expect(out).toMatchObject({ testsPassed: false });
    },
  );

  it.each([{ timedOut: true }, { signal: 'SIGKILL' }])(
    'does not call an 08b failure flaky when the rerun exits 0 after an interruption (%j)',
    async (interruption) => {
      await put('jest.config.js');
      m.ddevExec
        .mockResolvedValueOnce({
          exitCode: 1,
          output:
            'FAIL a.test.js\n  ● price\nTest Suites: 1 failed, 1 total\nTests: 1 failed, 1 total',
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          ...interruption,
          output: 'PASS a.test.js\nTest Suites: 1 passed, 1 total\nTests: 1 passed, 1 total',
        });
      const out = await apply(['a.test.js'], { ddev: true });
      expect(out).toMatchObject({ testsPassed: false });
      expect(out.testReruns?.[0]?.classification).not.toBe('flaky');
    },
  );

  it('forwards the 08b exit code even with a complete failure summary', async () => {
    await put('jest.config.js');
    m.run.mockResolvedValueOnce({
      ran: true,
      exitCode: 2,
      output: 'FAIL a.test.js\n  ● price\nTest Suites: 1 failed, 1 total\nTests: 1 failed, 1 total',
    });
    const out = await apply(['a.test.js']);
    expect(out).toMatchObject({
      testsPassed: false,
      testReruns: [{ classification: 'inconclusive', reason: expect.stringMatching(/exit/i) }],
    });
    expect(calls()).toHaveLength(1);
  });

  it('forwards the 08b command including the group directory and selected files', async () => {
    await haive();
    const decide = vi.spyOn(reruns, 'rerunFailures');
    try {
      m.run.mockResolvedValueOnce({ ran: true, exitCode: 1, output: 'failure' });
      await apply(['packages/api/test/a.test.ts']);
      expect(decide.mock.calls[0]?.[3].command).toBe(
        'cd packages/api && npx vitest run test/a.test.ts',
      );
    } finally {
      decide.mockRestore();
    }
  });

  it('quotes a Jest title for a raw DDEV rerun in 08b', async () => {
    await put('jest.config.js');
    m.ddevExec
      .mockResolvedValueOnce({
        exitCode: 1,
        output:
          "FAIL a.test.js\n  ● don't ; echo\nTest Suites: 1 failed, 1 total\nTests: 1 failed, 1 total",
      })
      .mockResolvedValueOnce({ exitCode: 0, output: 'Tests: 1 passed, 1 total' });
    const out = await apply(['a.test.js'], { ddev: true });
    expect(m.ddevExec.mock.calls[1]?.[1]).toBe(
      "'exec' '--raw' '--' 'npx' 'jest' '--runTestsByPath' 'a.test.js' '--testNamePattern' '^(?:don'\\''t ; echo)$'",
    );
    expect(out.testsPassed).toBe(true);
  });

  it('carries flaky evidence once across tester passes and drops superseded failures', async () => {
    await put('jest.config.js');
    const flaky = {
      classification: 'flaky',
      framework: 'jest',
      ids: ['a.test.js > price'],
      durationMs: 10,
      firstOutput: 'failed',
      rerunOutput: 'passed',
    };
    const prior = {
      testsCreated: ['a.test.js'],
      testsUpdated: [],
      testsDeleted: [],
      testReruns: [flaky, { ...flaky, classification: 'failed' }],
    };
    const first = await apply([], { iteration: 1, previousIterations: [{ applyOutput: prior }] });
    expect(first.testReruns).toEqual([flaky]);
    const second = await apply([], {
      iteration: 2,
      previousIterations: [{ applyOutput: prior }, { applyOutput: first }],
    });
    expect(second.testReruns).toEqual([flaky]);
  });

  it('refuses a first run that wrote its golden file', async () => {
    await haive();
    const snapshot = vi.mocked(readValidationSnapshot);
    snapshot.mockImplementation(async () => ({
      golden: await readFile(path.join(ws, 'golden.txt'), 'utf8').catch(() => 'absent'),
    }));
    m.run
      .mockImplementationOnce(async () => {
        await put('golden.txt', 'new baseline');
        return {
          ran: true,
          exitCode: 1,
          output: ' RUN  v5.1.2 /ws\n FAIL  test/a.test.ts > golden\n Tests  1 failed (1)',
        };
      })
      .mockResolvedValue({ ran: true, exitCode: 0, output: ' Tests  1 passed (1)' });
    try {
      const out = await apply(['packages/api/test/a.test.ts']);
      expect(out).toMatchObject({
        testsPassed: false,
        testReruns: [
          { classification: 'inconclusive', reason: expect.stringMatching(/tree changed/i) },
        ],
      });
      expect(calls()).toHaveLength(1);
      expect(testManagementStep.loop!.shouldContinue({ applyOutput: out } as never)).toBe(true);
    } finally {
      snapshot.mockReset();
    }
  });

  it('classifies a fail-once fixture as flaky without a fixer pass or a round', async () => {
    await haive();
    // These are the default summaries of a two-case Vitest fixture. The passing
    // sibling fails if the runner runs it twice.
    let first = true;
    const fixture = () => {
      if (first) {
        first = false;
        throw new Error('red once');
      }
    };
    m.run.mockImplementation(async (_, { argv }) => {
      if (!first && !argv.includes('--last-failed')) throw new Error('sibling repeated');
      try {
        fixture();
        return {
          ran: true,
          exitCode: 0,
          output: 'Last Failed  1 of 1 test files\n      Tests  1 passed | 1 skipped (2)',
        };
      } catch {
        return {
          ran: true,
          exitCode: 1,
          output:
            ' RUN  v5.1.2 /ws\n FAIL  test/a.test.ts > payment > should work\nError: red once\n      Tests  1 failed | 1 passed (2)',
        };
      }
    });
    try {
      const out = await apply(['packages/api/test/a.test.ts']);
      expect(calls()).toEqual([
        ['packages/api', 'npx vitest run test/a.test.ts'],
        ['packages/api', 'npx vitest run test/a.test.ts --last-failed'],
      ]);
      expect(out).toMatchObject({
        testsPassed: true,
        fixPasses: 0,
        testReruns: [
          {
            classification: 'flaky',
            ids: ['test/a.test.ts > payment > should work'],
            firstOutput: expect.stringContaining('red once'),
            rerunOutput: expect.stringContaining('1 passed'),
            durationMs: expect.any(Number),
          },
        ],
      });
      expect(testManagementStep.loop!.shouldContinue({ applyOutput: out } as never)).toBe(false);
      expect(testManagementStep.fixLoop!.evaluate(out)).toBeNull();
    } finally {
      m.run.mockReset();
    }
  });

  it('keeps an unreadable or partial failure set red without rerunning anything', async () => {
    await haive();
    m.run.mockResolvedValueOnce({
      ran: true,
      exitCode: 1,
      output: ' FAIL  test/a.test.ts > only one\n Tests  2 failed (2)',
    });
    const out = await apply(['packages/api/test/a.test.ts']);
    expect(calls()).toHaveLength(1);
    expect(out).toMatchObject({
      testsPassed: false,
      testReruns: [{ classification: 'not-rerun', reason: expect.stringMatching(/ids/i) }],
    });
  });

  it('records why a runner without a native test filter was not rerun', async () => {
    await put('cypress.config.ts');
    m.run.mockResolvedValueOnce({ ran: true, exitCode: 1, output: '1 failing' });
    const out = await apply(['a.spec.ts']);
    expect(calls()).toHaveLength(1);
    expect(out).toMatchObject({
      testsPassed: false,
      testReruns: [{ classification: 'not-rerun', reason: expect.stringMatching(/filter/) }],
    });
  });

  it('refuses --last-failed when the installed Playwright predates it', async () => {
    await haive();
    await put('node_modules/playwright/package.json', JSON.stringify({ version: '1.40.0' }));
    m.run.mockResolvedValueOnce({
      ran: true,
      exitCode: 1,
      output: '  1 failed\n    tests/e2e/login.spec.ts:1:1 › login',
    });
    const out = await apply(['tests/e2e/login.spec.ts']);
    expect(out).toMatchObject({
      testsPassed: false,
      testReruns: [
        { classification: 'inconclusive', reason: expect.stringContaining('--last-failed') },
      ],
    });
    expect(calls()).toHaveLength(1);
  });

  it('keeps each group independent and rejects a green exit without any passing tests', async () => {
    await haive();
    await put('node_modules/playwright/package.json', JSON.stringify({ version: '1.66.0' }));
    m.run
      .mockResolvedValueOnce({
        ran: true,
        exitCode: 1,
        output: '  1 failed\n    tests/e2e/login.spec.ts:1:1 › login',
      })
      .mockResolvedValueOnce({ ran: true, exitCode: 0, output: '  1 passed (1s)' })
      .mockResolvedValueOnce({
        ran: true,
        exitCode: 1,
        output: ' RUN  v5.1.2 /ws\n FAIL  test/a.test.ts > total\n Tests  1 failed (1)',
      })
      .mockResolvedValueOnce({ ran: true, exitCode: 0, output: 'No failed tests found' });
    const out = await apply(['tests/e2e/login.spec.ts', 'packages/api/test/a.test.ts']);
    expect(out).toMatchObject({
      testsPassed: false,
      testReruns: [{ classification: 'flaky' }, { classification: 'inconclusive' }],
    });
    expect(calls()[1]).toEqual(['', 'npx playwright test tests/e2e/login.spec.ts --last-failed']);
    expect(testManagementStep.loop!.shouldContinue({ applyOutput: out } as never)).toBe(true);
  });
});
