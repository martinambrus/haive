import { expect, it, vi } from 'vitest';
import { RERUN_LIMITS, rerunFailures } from './_test-rerun.js';

const checkTree = async () => null;

it('keeps literal Jest titles in one suite and escapes regex characters', async () => {
  const run = vi.fn(async () => ({
    ran: true,
    passed: true,
    output: 'Tests:  1 skipped, 1 passed, 2 total',
  }));
  const result = await rerunFailures(
    'jest',
    'FAIL test/a.test.js\n  ● price › $1.00?\nTest Suites: 1 failed, 1 total\nTests:  1 failed, 1 passed, 2 total',
    run,
    { checkTree, files: ['test/a.test.js'] },
  );
  expect(result.classification).toBe('flaky');
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      args: [
        '--runTestsByPath',
        'test/a.test.js',
        '--testNamePattern',
        String.raw`^(?:price(?: | › )\$1\.00\?)$`,
      ],
    }),
  );
});

it('uses one anchored PHPUnit filter and requires both results', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'OK (1 test, 1 assertion)' }));
  const result = await rerunFailures(
    'phpunit',
    '..FF 4 / 4 (100%)\n1) TestA::testA\n2) TestB::testB\nTests: 4, Assertions: 4, Failures: 2.',
    run,
    { checkTree },
  );
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ args: ['--filter', '/^(?:TestA::testA|TestB::testB)$/'] }),
  );
  expect(result.classification).toBe('inconclusive');
});

it('refuses oversized or out-of-scope failure selectors as a whole', async () => {
  expect(RERUN_LIMITS).toEqual({ ids: 50, idChars: 512 });
  const run = vi.fn();
  const output =
    '=== short test summary info ===\nFAILED test_a.py::test_a\nFAILED test_b.py::test_b\n=== 2 failed in 0.1s ===';
  for (const [files, limits] of [
    [['test_a.py'], RERUN_LIMITS],
    [undefined, { ids: 1, idChars: 512 }],
    [undefined, { ids: 2, idChars: 4 }],
  ] as const) {
    expect(
      (
        await rerunFailures('pytest', output, run, {
          checkTree,
          files: files && [...files],
          limits,
        })
      ).classification,
    ).toBe('not-rerun');
  }
  expect(run).not.toHaveBeenCalled();
});

const jestFailure =
  'FAIL a.test.js\n  ● price\nTest Suites: 1 failed, 1 total\nTests: 1 failed, 1 total';
const vitestFailure = ' RUN  v5.1.2 /ws\n FAIL  a.test.ts > price\n Tests  1 failed (1)';
const pytestFailure =
  '=== short test summary info ===\nFAILED test_a.py::test_a\n=== 1 failed in 0.1s ===';
const phpFailure = '1) TestA::testA\nTests: 3, Assertions: 3, Failures: 1.';

it.each([
  ['pytest', 'stopping after 1 failures\n' + pytestFailure, 'pytest'],
  ['jest', jestFailure.replace('1 total', '1 of 3 total'), 'jest'],
  ['jest', jestFailure, 'jest --bail'],
  ['jest', '"bail": 1,\n' + jestFailure, 'jest'],
  ['vitest', vitestFailure.replace('(1)', '(2)'), 'vitest run'],
  ['vitest', ' Test Files  1 failed (2)\n' + vitestFailure, 'vitest run'],
  ['vitest', vitestFailure, 'vitest run --bail 1'],
  ['vitest', 'config: { bail: true }\n' + vitestFailure, 'vitest run'],
  ['phpunit', '..F    3 / 10 ( 30%)\n' + phpFailure, 'phpunit'],
  ['phpunit', 'stopOnFailure="true"\n... 3 / 3 (100%)\n' + phpFailure, 'phpunit'],
  ['phpunit', phpFailure, 'phpunit'],
] as const)(
  'refuses incomplete first runs for %s (case %#)',
  async (framework, output, command) => {
    const run = vi.fn(async () => ({ ran: true, passed: true, output: ' Tests  1 passed (1)' }));
    expect(await rerunFailures(framework, output, run, { command, checkTree })).toMatchObject({
      classification: 'inconclusive',
      reason: expect.stringMatching(/bail|stop|incomplete/i),
    });
    expect(run).not.toHaveBeenCalled();
  },
);

it('refuses a Playwright snapshot write even for an ignored file', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: '  1 passed (1s)' }));
  expect(
    await rerunFailures(
      'playwright',
      "A snapshot doesn't exist, writing actual.\n  1 failed\n    a.ts:1:1 › screenshot",
      run,
      { checkTree },
    ),
  ).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/snapshot/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it('rejects two failing Jest suites when the second header has a duration', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'Tests: 2 passed, 2 total' }));
  const output =
    'FAIL a.test.js\n  ● first\nFAIL b.test.js (7 s)\n  ● second\nTest Suites: 2 failed, 2 total\nTests: 2 failed, 1 passed, 3 total';
  expect(await rerunFailures('jest', output, run, { checkTree })).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/suite/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it.each([
  '[sandbox run ended without an exit status: timed out after 600s]',
  '[sandbox run ended without an exit status: SIGTERM]',
  'ERROR: Coverage for lines (70%) does not meet global threshold (80%)',
  'FAIL Required test coverage of 90% not reached. Total coverage: 50%',
  'ERROR at teardown of test_a',
  'UnhandledPromiseRejection: bad setup',
  'Vitest caught 1 unhandled error during the test run',
  'Jest has detected the following 1 open handle potentially keeping Jest from exiting',
  'Jest did not exit one second after the test run has completed.',
  '  1 error was not a part of any test',
  '  Errors  1 error',
])('keeps an independent failure blocking (%s)', async (failure) => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: '=== 1 passed in 1s ===' }));
  expect(
    await rerunFailures('pytest', pytestFailure + '\n' + failure, run, { checkTree }),
  ).toMatchObject({
    classification: 'inconclusive',
    reason: expect.any(String),
  });
  expect(run).not.toHaveBeenCalled();
});

it.each(['ERROR: file or directory not found', 'no tests ran', 'unknown option --filter', ''])(
  'explains an empty rerun (%s)',
  async (output) => {
    const run = vi.fn(async () => ({ ran: true, passed: false, output }));
    expect(await rerunFailures('pytest', pytestFailure, run, { checkTree })).toMatchObject({
      classification: 'inconclusive',
      reason: expect.stringMatching(/no .*test/i),
      rerunOutput: expect.any(String),
    });
    expect(run).toHaveBeenCalledOnce();
  },
);

it.each(['v4.1.0', ''])(
  'does not send --last-failed to an unsupported or unidentified Vitest (%s)',
  async (version) => {
    const run = vi.fn(async () => ({ ran: true, passed: true, output: ' Tests  1 passed (1)' }));
    expect(
      await rerunFailures('vitest', vitestFailure.replace('v5.1.2', version), run, { checkTree }),
    ).toMatchObject({
      classification: 'inconclusive',
      reason: expect.stringContaining('--last-failed'),
    });
    expect(run).not.toHaveBeenCalled();
  },
);

it('refuses a stale pass count followed by an empty selection', async () => {
  const run = vi.fn(async () => ({
    ran: true,
    passed: true,
    output: '=== 1 passed in 1s ===\n=== no tests ran ===',
  }));
  expect(await rerunFailures('pytest', pytestFailure, run, { checkTree })).toMatchObject({
    classification: 'inconclusive',
    reason: expect.any(String),
  });
});

it.each([
  'Property failed after 13 tests',
  'Counterexample: [0]',
  'Falsifying example: test_price(n=0)',
  'minimal failing input: n = 0',
])('keeps a property failure blocking (%s)', async (marker) => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: ' Tests  1 passed (1)' }));
  expect(
    await rerunFailures('vitest', marker + '\n' + vitestFailure, run, { checkTree }),
  ).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/counterexample/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it.each([
  ['vitest', vitestFailure, 'error during close', /teardown/i],
  ['vitest', vitestFailure, 'ERROR: Uncovered lines (8) exceed global threshold (5)', /coverage/i],
  [
    'jest',
    jestFailure,
    'Jest: Uncovered count for lines (8) exceeds global threshold (5)',
    /coverage/i,
  ],
] as const)(
  'refuses a separate %s failure (%s, %s)',
  async (framework, report, problem, reason) => {
    const run = vi.fn(async () => ({
      ran: true,
      passed: true,
      output: framework === 'jest' ? 'Tests: 1 passed, 1 total' : ' Tests  1 passed (1)',
    }));
    expect(
      await rerunFailures(framework, report + '\n' + problem, run, { checkTree }),
    ).toMatchObject({
      classification: 'inconclusive',
      reason: expect.stringMatching(reason),
    });
    expect(run).not.toHaveBeenCalled();
  },
);

it.each(['Deprecations', 'Notices'])('refuses PHPUnit %s beside a named failure', async (kind) => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'OK (1 test, 1 assertion)' }));
  const report =
    '..F 3 / 3 (100%)\n' + phpFailure.replace('Failures: 1.', `Failures: 1, ${kind}: 1.`);
  expect(await rerunFailures('phpunit', report, run, { checkTree })).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/deprecation|notice/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it.each([
  'Remaining direct deprecation notices (1)',
  'Remaining indirect deprecation notices (3)',
  'Remaining self deprecation notices (2)',
  'Remaining deprecation notices (1)',
  'Other deprecation notices (2)',
  'Unsilenced deprecation notices (1)',
])('refuses the Symfony PHPUnit bridge report "%s"', async (notice) => {
  // The bridge can fail the run on a deprecation threshold while the Tests line counts one failure.
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'OK (1 test, 1 assertion)' }));
  const report = `..F 3 / 3 (100%)\n${phpFailure}\n\n${notice}\n\n  1x: Since symfony/x 6.1: old call.`;
  expect(await rerunFailures('phpunit', report, run, { checkTree })).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/deprecation/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it('ignores a passing test printed as FAILED in a pytest -rN log', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: '=== 1 passed in 1s ===' }));
  const log = 'FAILED x.py::test_ok\n=== 1 failed, 1 passed in 1s ===';
  expect(
    await rerunFailures('pytest', log, run, { checkTree, command: 'pytest -rN' }),
  ).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/summary/i),
  });
  expect(run).not.toHaveBeenCalled();
});

it('selects only the pytest IDs after the short summary header', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: '=== 1 passed in 1s ===' }));
  const log = 'FAILED x.py::test_ok\n' + pytestFailure;
  expect(await rerunFailures('pytest', log, run, { checkTree })).toMatchObject({
    ids: ['test_a.py::test_a'],
    classification: 'flaky',
  });
  expect(run).toHaveBeenCalledWith({ args: ['test_a.py::test_a'], replaceFiles: true });
});

const oneJestFailure =
  'FAIL test/a.test.js\n  ● price\nTest Suites: 1 failed, 1 total\nTests:  1 failed, 1 passed, 2 total';

it('selects a Jest title by both readings of its separator', async () => {
  // `price › refund` can be a test inside describe('price') or a test named that way.
  const run = vi.fn(async (_filter: { args: string[] }) => ({
    ran: true,
    passed: true,
    output: 'Tests:  1 passed, 1 total',
  }));
  await rerunFailures('jest', oneJestFailure.replace('● price', '● price › refund (x.y)'), run, {
    checkTree,
    files: ['test/a.test.js'],
  });
  const args = run.mock.calls[0]![0].args;
  const pattern = new RegExp(args[args.indexOf('--testNamePattern') + 1]!);
  expect(pattern.test('price refund (x.y)')).toBe(true);
  expect(pattern.test('price › refund (x.y)')).toBe(true);
  expect(pattern.test('price refund (xzy)')).toBe(false);
  // Both tests exist: the extra pass is not the single test that failed.
  run.mockResolvedValueOnce({ ran: true, passed: true, output: 'Tests:  2 passed, 2 total' });
  const both = await rerunFailures(
    'jest',
    oneJestFailure.replace('● price', '● price › refund (x.y)'),
    run,
    { checkTree, files: ['test/a.test.js'] },
  );
  expect(both.classification).not.toBe('flaky');
});

it('refuses a run that reports obsolete snapshots in another suite', async () => {
  const run = vi.fn();
  const result = await rerunFailures(
    'jest',
    `${oneJestFailure}\nSnapshots:   1 obsolete, 2 passed, 3 total`,
    run,
    { checkTree, files: ['test/a.test.js'] },
  );
  expect(result).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/obsolete/),
  });
  expect(run).not.toHaveBeenCalled();
});

it('does not call a rerun flaky when the rerun changed the test tree', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'Tests:  1 passed, 1 total' }));
  const trees = [null, 'The test tree changed during the first run.'];
  const result = await rerunFailures('jest', oneJestFailure, run, {
    checkTree: async () => trees.shift() ?? null,
    files: ['test/a.test.js'],
  });
  expect(run).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    classification: 'inconclusive',
    reason: expect.stringMatching(/during the filtered rerun/),
  });
});

it.each([
  ['npx jest test/a.test.js test/b.test.js', 'not-rerun'],
  ['jest --ci', 'flaky'],
  ['pytest tests/test_a.py', 'not-rerun'],
] as const)(
  'declines a rerun when the command %s names its own files',
  async (command, expected) => {
    const run = vi.fn(async () => ({
      ran: true,
      passed: true,
      output: command.startsWith('pytest') ? '=== 1 passed in 1s ===' : 'Tests:  1 passed, 1 total',
    }));
    const output = command.startsWith('pytest')
      ? '=== short test summary info ===\nFAILED tests/test_a.py::test_a\n=== 1 failed in 0.1s ==='
      : oneJestFailure;
    const framework = command.startsWith('pytest') ? 'pytest' : 'jest';
    const result = await rerunFailures(framework, output, run, { checkTree, command });
    expect(result.classification).toBe(expected);
    if (expected === 'not-rerun') expect(run).not.toHaveBeenCalled();
  },
);
