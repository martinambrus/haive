import { expect, it, vi } from 'vitest';
import { RERUN_LIMITS, rerunFailures } from './_test-rerun.js';

it('keeps literal Jest titles in one suite and escapes regex characters', async () => {
  const run = vi.fn(async () => ({
    ran: true,
    passed: true,
    output: 'Tests:  1 skipped, 1 passed, 2 total',
  }));
  const result = await rerunFailures(
    'jest',
    'FAIL test/a.test.js\n  ● price › $1.00?\nTests:  1 failed, 1 passed, 2 total',
    run,
    ['test/a.test.js'],
  );
  expect(result.classification).toBe('flaky');
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      args: [
        '--runTestsByPath',
        'test/a.test.js',
        '--testNamePattern',
        String.raw`^(?:price \$1\.00\?)$`,
      ],
    }),
  );
});

it('uses one anchored PHPUnit filter and requires both results', async () => {
  const run = vi.fn(async () => ({ ran: true, passed: true, output: 'OK (1 test, 1 assertion)' }));
  const result = await rerunFailures(
    'phpunit',
    '1) TestA::testA\n2) TestB::testB\nTests: 4, Assertions: 4, Failures: 2.',
    run,
  );
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ args: ['--filter', '/^(?:TestA::testA|TestB::testB)$/'] }),
  );
  expect(result.classification).toBe('inconclusive');
});

it('refuses oversized or out-of-scope failure selectors as a whole', async () => {
  expect(RERUN_LIMITS).toEqual({ ids: 50, idChars: 512 });
  const run = vi.fn();
  const output = 'FAILED test_a.py::test_a\nFAILED test_b.py::test_b\n=== 2 failed in 0.1s ===';
  for (const [files, limits] of [
    [['test_a.py'], RERUN_LIMITS],
    [undefined, { ids: 1, idChars: 512 }],
    [undefined, { ids: 2, idChars: 4 }],
  ] as const) {
    expect(
      (await rerunFailures('pytest', output, run, files && [...files], limits)).classification,
    ).toBe('not-rerun');
  }
  expect(run).not.toHaveBeenCalled();
});
