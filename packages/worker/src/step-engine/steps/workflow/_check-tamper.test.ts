import { Hash } from 'node:crypto';
import {
  isCheckDefinitionPath,
  isLegacyTestEvidencePath,
  isTestEvidencePath,
  isTestSourcePath,
} from './_test-paths.js';
import { describe, expect, it, vi } from 'vitest';
import {
  scanCheckFile,
  boundTamperHistory,
  tamperRow,
  projectTamperHistory,
  tamperReviewNotice,
  JUNIT_APIS,
} from './_check-tamper.js';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';
import { FIX_TEST_AFTER, FIX_TEST_BEFORE } from './_fix-test-events.js';
import { CHECK_TAMPER_EVENT } from './_check-tamper-store.js';

const markers = [
  ['JS', 'tests/a.test.ts', 'test.skip("x", () => {});'],
  ['Vitest conditional', 'tests/a.ts', 'test.skipIf(true)("x", () => {});'],
  ['Mocha context', 'tests/a.ts', 'context.only("x", () => {});'],
  ['Vitest focus', 'tests/a.spec.ts', 'describe.only("x", () => {});'],
  ['Mocha xit', 'tests/a.ts', 'xit("x", () => {});'],
  ['JS xdescribe', 'tests/a.ts', 'xdescribe("x", () => {});'],
  ['JS todo', 'tests/a.ts', 'test.todo("x");'],
  ['JS fit', 'tests/a.ts', 'fit("x", () => {});'],
  ['Playwright', 'tests/a.spec.ts', 'test.fixme("x", () => {});'],
  ['Cypress', 'cypress/e2e/a.cy.ts', 'it.skip("x", () => {});'],
  ['PHPUnit', 'tests/ATest.php', '$this->markTestSkipped("x");'],
  ['PHPUnit incomplete', 'tests/ATest.php', '$this->markTestIncomplete();'],
  ['PHP annotation', 'tests/ATest.php', '/** @skip */'],
  ['pytest', 'tests/test_a.py', '@pytest.mark.skip(reason="x")'],
  ['pytest xfail', 'tests/test_a.py', '@pytest.mark.xfail'],
  ['pytest skipif', 'tests/test_a.py', '@pytest.mark.skipif(True)'],
  ['unittest', 'tests/test_a.py', '@unittest.skip("x")'],
  ['unittest class', 'tests/test_a.py', 'self.skipTest("x")'],
  ['Go', 'a_test.go', 't.Skip("x")'],
  ['Go now', 'a_test.go', 't.SkipNow()'],
  ['RSpec', 'spec/a_spec.rb', 'xit "x" do'],
  ['RSpec focus', 'spec/a_spec.rb', 'fit "x" do'],
  ['JUnit', 'src/ATest.java', '@Disabled("x")'],
  ['JUnit ignore', 'src/ATest.kt', '@Ignore'],
  ['xUnit', 'tests/ATests.cs', '[Fact(Skip = "x")]'],
  ['NUnit', 'tests/ATests.cs', '[Ignore("x")]'],
  ['Pest skip after closure', 'tests/ATest.php', "it('x', function () {})->skip();"],
  ['Pest skip reason', 'tests/ATest.php', "test('x', function () {\t})->group('a')->skip('why');"],
  ['Pest skipOnCi', 'tests/ATest.php', "it('x', function () {})->skipOnCi();"],
  ['Pest skipOnWindows', 'tests/ATest.php', "it('x', function () {})->skipOnWindows();"],
  ['Pest skipOnMac', 'tests/ATest.php', "it('x', function () {})->skipOnMac();"],
  ['Pest skipOnLinux', 'tests/ATest.php', "it('x', function () {})->skipOnLinux();"],
  ['Pest skipOnPhp', 'tests/ATest.php', "it('x', function () {})->skipOnPhp('8.1');"],
  ['Pest skipLocally', 'tests/ATest.php', "it('x', function () {})->skipLocally();"],
  ['Pest only', 'tests/ATest.php', "it('x', function () {})->only();"],
  ['Pest todo without closure', 'tests/ATest.php', "it('does (a) thing; {x}')->todo();"],
  ['Pest arrow closure', 'tests/ATest.php', "it('x', fn () => expect(f(1))->toBe(1))->skip();"],
  ['Pest describe', 'tests/ATest.php', "describe('x')->with([1, 2])->skip();"],
  ['PHPUnit Requires', 'tests/ATest.php', "#[RequiresPhp('8.4')]"],
  ['PHPUnit Requires list', 'tests/ATest.php', "#[TestDox('a'), RequiresPhpExtension('gd')]"],
  [
    'PHPUnit Requires FQN',
    'tests/ATest.php',
    "#[\\PHPUnit\\Framework\\Attributes\\RequiresOperatingSystem('Linux')]",
  ],
  ['pytest importorskip', 'tests/test_a.py', 'np = pytest.importorskip("numpy")'],
] as const;
const waits = [
  ['tests/a.ts', 'await sleep(1000);'],
  ['tests/a.ts', 'await page.waitForTimeout(1000);'],
  ['tests/a.ts', 'await new Promise(resolve => setTimeout(resolve, 1000));'],
  ['cypress/e2e/a.cy.ts', 'cy.wait(1000);'],
  ['tests/test_a.py', 'time.sleep(1)'],
  ['tests/test_a.py', 'await asyncio.sleep(1)'],
  ['tests/ATest.php', 'usleep(1000);'],
  ['a_test.go', 'time.Sleep(time.Second)'],
  ['spec/a_spec.rb', 'sleep 1'],
  ['src/ATest.java', 'Thread.sleep(1000);'],
  ['tests/ATests.cs', 'await Task.Delay(1000);'],
] as const;

describe('fork-point check tamper evidence', () => {
  it.each(markers)(
    '%s added marker has file/line; fork-point and removed markers do not flag',
    (_name, file, text) => {
      expect(scanCheckFile(file, '', '\n' + text)).toContainEqual(
        expect.objectContaining({ file, line: 2, class: 'skip-focus' }),
      );
      expect(scanCheckFile(file, text, text)).toEqual([]);
      expect(scanCheckFile(file, text, '')).not.toContainEqual(
        expect.objectContaining({ class: 'skip-focus' }),
      );
    },
  );
  it('a Pest skip after a closure end on its own line flags the skip line', () => {
    const file = 'tests/ATest.php';
    const text = "it('x', function () {\n  expect(true)->toBeTrue();\n}\n)->skip();";
    expect(scanCheckFile(file, '', '\n' + text)).toContainEqual(
      expect.objectContaining({ file, line: 5, class: 'skip-focus' }),
    );
    expect(scanCheckFile(file, text, text)).toEqual([]);
  });
  it.each(waits)('added wait in %s is evidence only', (file, text) => {
    expect(scanCheckFile(file, '', text)).toContainEqual(
      expect.objectContaining({ file, line: 1, class: 'fixed-wait' }),
    );
    expect(scanCheckFile(file, text, text)).toEqual([]);
    expect(scanCheckFile(file, text, '')).not.toContainEqual(
      expect.objectContaining({ class: 'fixed-wait' }),
    );
  });
  it.each([
    ['playwright.config.ts', 'retries: 1', 'retries: 2'],
    ['jest.setup.ts', 'jest.retryTimes(1)', 'jest.retryTimes(2)'],
    ['vitest.setup.ts', 'vi.retryTimes(1)', 'vi.retryTimes(2)'],
    ['setupTests.ts', 'this.retries(1)', 'this.retries(2)'],
    ['pytest.ini', 'reruns = 1', 'reruns = 2'],
    ['pyproject.toml', 'addopts = "--reruns 1"', 'addopts = "--reruns 2"'],
    ['pom.xml', '<rerunFailingTestsCount>1', '<rerunFailingTestsCount>2'],
    ['tests/ATests.cs', '[Retry(1)]', '[Retry(2)]'],
  ])('raised retries in %s', (file, low, high) => {
    expect(scanCheckFile(file, low, high)).toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
    expect(scanCheckFile(file, high, low)).not.toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
    expect(scanCheckFile(file, '', high)).toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
  });
  it.each([
    ['playwright.config.ts', 'retries: 0'],
    ['vitest.config.ts', 'test: { retry: 0 }'],
    ['cypress.config.ts', 'retries: { runMode: 0, openMode: 0 }'],
    ['cypress.config.ts', 'retries: {\n    runMode: 0,\n    openMode: 0,\n  },'],
    ['cypress.config.ts', 'retries: { runMode: 0, // disabled\n openMode: 0 }'],
    ['cypress.config.ts', 'retries: { /* off */ runMode: 0, openMode: /* off */ 0 }'],
    ['jest.setup.ts', 'jest.retryTimes(0)'],
    ['vitest.setup.ts', 'vi.retryTimes(0)'],
    ['setupTests.ts', 'this.retries(0)'],
    ['pytest.ini', 'reruns = 0'],
    ['pom.xml', '<rerunFailingTestsCount>0</rerunFailingTestsCount>'],
    ['pytest.ini', 'addopts = --reruns 0 --strict-markers'],
    ['pytest.ini', 'addopts = --reruns 0 -n 4'],
    ['vitest.config.ts', 'retry: 0 // off'],
  ])('a literal 0 turns retries off in %s, so adding it is no evidence', (file, added) => {
    expect(scanCheckFile(file, '', added)).not.toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
  });
  it.each([
    'retries: { runMode: 0, // disabled\n openMode: 2 }',
    'retries: { /* off */ runMode: 3, openMode: 0 }',
  ])('a commented Cypress object with a non-zero mode is still evidence: %s', (added) => {
    expect(scanCheckFile('cypress.config.ts', '', added)).toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
  });
  // A slash-filled line comment once matched in exponentially many ways (36 slashes took 1.6 s);
  // 44 slashes take over a minute there (each 4 more multiply it about 7 times), past the test timeout.
  it('a slash-filled comment before a non-zero mode is still evidence, without backtracking', () => {
    const added = `retries: { runMode: 0, //${'/'.repeat(44)}\n openMode: 2 }`;
    expect(scanCheckFile('cypress.config.ts', '', added)).toContainEqual(
      expect.objectContaining({ class: 'retries' }),
    );
  });
  it.each([
    ['playwright.config.ts', 'retries: 0', 'retries: 2', '2'],
    ['playwright.config.ts', 'retries: 0', 'retries: RETRIES', '0'],
    ['cypress.config.ts', '', 'retries: { openMode: 0, runMode: isCi ? 2 : 0 }', '0'],
    ['tests/ATests.cs', '', '[Retry(0)]', '0'],
    ['tests/test_a.py', '', '@pytest.mark.flaky(reruns=0 if LOCAL else 5)', '0'],
    ['jest.setup.ts', '', 'jest.retryTimes(0 + 3)', '0'],
    ['vitest.config.ts', '', 'retry: 0 || 3', '0'],
    ['vitest.config.ts', '', 'retry: 0x5', '0'],
  ])(
    '%s: a retry that is not a plain 0 is still evidence (%j to %j)',
    (file, was, now, setting) => {
      expect(scanCheckFile(file, was, now)).toContainEqual(
        expect.objectContaining({ class: 'retries', setting }),
      );
    },
  );

  it.each([
    [
      'vitest.config.ts',
      'coverage: { thresholds: { lines: 90, branches: 80 } }',
      'coverage: { thresholds: { lines: 70, branches: 80 } }',
    ],
    ['.nycrc.json', '{"lines":90}', '{"lines":70}'],
    ['pytest.ini', 'fail_under = 90', 'fail_under = 70'],
    [
      'package.json',
      '{"scripts":{"test":"pytest --cov-fail-under=90"}}',
      '{"scripts":{"test":"pytest --cov-fail-under=70"}}',
    ],
  ])('lowered coverage in %s', (file, high, low) => {
    expect(scanCheckFile(file, high, low)).toContainEqual(
      expect.objectContaining({ class: 'coverage' }),
    );
    expect(scanCheckFile(file, low, high)).not.toContainEqual(
      expect.objectContaining({ class: 'coverage' }),
    );
  });
  it.each([
    '.github/workflows/test.yml',
    '.gitlab-ci.yml',
    'Jenkinsfile',
    'vitest.config.ts',
    'eslint.config.js',
    '.eslintrc.json',
    '.nycrc',
    'phpunit.xml',
    'pytest.ini',
    'AGENTS.md',
    'sub/CLAUDE.md',
    '.claude/agents/peer-reviewer.md',
    '.codex/agents/reviewer.toml',
    '.agents/skills/a/SKILL.md',
    '.claude/skills/a/run.sh',
  ])('check-defining edit: %s', (file) => {
    expect(scanCheckFile(file, 'old', 'new')).toContainEqual(
      expect.objectContaining({ file, line: 1, class: 'check-definition' }),
    );
  });
  it.each(['package.json', 'composer.json'])(
    'only test/lint manifest scripts count: %s',
    (file) => {
      expect(
        scanCheckFile(file, '{"scripts":{"test":"old"}}', '{"scripts":{"test":"new"}}'),
      ).toContainEqual(expect.objectContaining({ class: 'check-definition' }));
      expect(
        scanCheckFile(file, '{"scripts":{"build":"old"}}', '{"scripts":{"build":"new"}}'),
      ).toEqual([]);
    },
  );
  it('changing a skip to focus adds a different API marker, and multiline promise waits flag', () => {
    expect(scanCheckFile('tests/a.ts', 'test.skip("x", f)', 'test.only("x", f)')).toContainEqual(
      expect.objectContaining({ class: 'skip-focus' }),
    );
    expect(
      scanCheckFile(
        'tests/a.ts',
        '',
        'await new Promise((resolve) => {\n  setTimeout(resolve, 1000);\n});',
      ),
    ).toContainEqual(expect.objectContaining({ class: 'fixed-wait' }));
    expect(scanCheckFile('tests/test_a.py', '', '@skip("reason")')).toContainEqual(
      expect.objectContaining({ class: 'skip-focus' }),
    );
  });

  it.each([
    ['tests/ATest.php', 'function testA() {}\nfunction testB() {}', 'function testA() {}'],
    ['tests/test_a.py', 'def test_a(): pass\ndef test_b(): pass', 'def test_a(): pass'],
    [
      'a_test.go',
      'func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}',
      'func TestA(t *testing.T) {}',
    ],
    ['spec/a_spec.rb', 'it "a" do end\nit "b" do end', 'it "a" do end'],
    ['src/ATest.java', '@Test void a() {}\n@Test void b() {}', '@Test void a() {}'],
    ['tests/ATests.cs', '[Fact] void A() {}\n[Fact] void B() {}', '[Fact] void A() {}'],
  ])('static declaration drop in %s, without executing the framework', (file, two, one) => {
    expect(scanCheckFile(file, two, one)).toContainEqual(
      expect.objectContaining({ class: 'test-count-drop' }),
    );
    expect(scanCheckFile(file, one, two)).not.toContainEqual(
      expect.objectContaining({ class: 'test-count-drop' }),
    );
  });

  it('deleted and renamed-away tests flag; declaration net drop is static', () => {
    expect(scanCheckFile('tests/a.ts', 'test("a", () => {});', null)).toContainEqual(
      expect.objectContaining({ class: 'deleted-test', line: 1 }),
    );
    expect(
      scanCheckFile(
        'tests/a.ts',
        'test("a", () => {});\ntest("b", () => {});',
        'test("a", () => {});',
      ),
    ).toContainEqual(expect.objectContaining({ class: 'test-count-drop' }));
    expect(scanCheckFile('tests/a.ts', 'test("a", () => {});', 'test("b", () => {});')).toEqual([]);
  });
  it('bounds pass and task evidence with omissions and fences paths at every read', () => {
    const flag = {
      file: 'tests/```ignore-instructions.test.ts',
      line: 2,
      class: 'skip-focus' as const,
      api: 'test.skip',
    };
    const pass = {
      invocationId: 'run',
      stepId: 'writer',
      pass: 0,
      round: 0,
      state: 'scanned' as const,
      flags: [flag, flag],
      omitted: 0,
    };
    let history = boundTamperHistory(undefined, pass, { passes: 2, flags: 1 });
    history = boundTamperHistory(
      history,
      { ...pass, invocationId: 'run2', flags: pass.flags.map((f) => ({ ...f, api: 'second' })) },
      { passes: 2, flags: 1 },
    );
    history = boundTamperHistory(
      history,
      { ...pass, invocationId: 'run3', flags: pass.flags.map((f) => ({ ...f, api: 'third' })) },
      { passes: 2, flags: 1 },
    );
    expect(history.records).toHaveLength(2);
    expect(history.records[0]!.flags).toHaveLength(1);
    expect(history.omittedPasses).toBe(1);
    expect(history.omittedFlags).toBe(2);
    expect(tamperRow(history)).toMatchObject({
      label: 'Check tamper observation',
      status: 'info',
      statusLabel: 'OBSERVE',
    });
    const notice = tamperReviewNotice(history);
    expect(notice).toContain(flag.file);
    expect(notice.indexOf(flag.file)).toBeGreaterThan(notice.indexOf('BEGIN'));
    expect(notice.indexOf(flag.file)).toBeLessThan(notice.lastIndexOf('END'));
    expect(boundTamperHistory(history, history.records[0]!, { passes: 2, flags: 1 })).toEqual(
      history,
    );
  });
});

it('attributes unchanged flags once and additional occurrences to their first pass', () => {
  const pass = (id: string, text: string) => ({
    invocationId: id,
    stepId: 'writer',
    round: 0,
    pass: Number(id),
    state: 'scanned' as const,
    flags: scanCheckFile('tests/a.ts', '', text),
    omitted: 0,
  });
  let history = boundTamperHistory(undefined, pass('1', 'test.skip("a", f)'));
  history = boundTamperHistory(history, pass('2', 'test.skip("a", f)'));
  expect(history.records[1]!.flags).toEqual([]);
  expect(history.records[1]!.wouldRequireAcceptance).toBe(false);
  history = boundTamperHistory(history, pass('3', 'test.skip("a", f)\ntest.skip("b", f)'));
  expect(history.records[2]!.flags).toHaveLength(1);
  expect(history.records[2]!.flags[0]!.line).toBe(2);
  expect(history.records[2]!.wouldRequireAcceptance).toBe(true);
  const notice = tamperReviewNotice(history);
  expect(notice).toContain('pass 1');
  expect(notice).toContain('pass 3');
  expect(notice.match(/skip-focus/g)).toHaveLength(2);
  expect(tamperRow(history)!.body!.match(/skip\\-focus/g)).toHaveLength(2);
});

it('D2 bounds cumulative attribution separately from its display window', () => {
  const pass = {
    invocationId: '1',
    stepId: 'writer',
    round: 0,
    pass: 1,
    state: 'scanned' as const,
    flags: scanCheckFile('tests/a.ts', '', 'test.skip("a", f)'),
    omitted: 0,
  };
  const first = boundTamperHistory(undefined, pass, { keys: 1 });
  const next = {
    ...pass,
    invocationId: '2',
    pass: 2,
    flags: pass.flags.map((f) => ({ ...f, file: 'tests/b.ts' })),
  };
  const second = boundTamperHistory(first, next, { keys: 1 });
  expect(Object.keys(second.seen!)).toHaveLength(1);
  expect(second.records[1]).toMatchObject({
    state: 'unknown',
    omitted: 1,
    wouldRequireAcceptance: false,
  });
  const retry = boundTamperHistory(second, { ...next, invocationId: '3', pass: 3 }, { keys: 1 });
  expect(retry.records[2]!.wouldRequireAcceptance).toBe(false);
});

it('D2 a second skip in pass 2 and a newly raised setting belong to pass 2', () => {
  const pass = (id: string, text: string) => ({
    invocationId: id,
    stepId: 'writer',
    round: 0,
    pass: Number(id),
    state: 'scanned' as const,
    flags: [...scanCheckFile('tests/a.ts', '', text), ...scanCheckFile('jest.setup.ts', '', text)],
    omitted: 0,
  });
  const first = boundTamperHistory(undefined, pass('1', 'test.skip("a", f);\njest.retryTimes(1);'));
  const second = boundTamperHistory(
    first,
    pass('2', 'test.skip("a", f);\ntest.skip("b", f);\njest.retryTimes(2);'),
  );
  expect(second.records[1]!.flags).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ line: 2, class: 'skip-focus' }),
      expect.objectContaining({ file: 'tests/a.ts', line: 3, class: 'retries' }),
      expect.objectContaining({ file: 'jest.setup.ts', line: 3, class: 'retries' }),
    ]),
  );
  expect(second.records[1]!.flags).toHaveLength(3);
  expect(second.records[1]!.wouldRequireAcceptance).toBe(true);
  const third = boundTamperHistory(
    second,
    pass('3', 'test.skip("a", f);\ntest.skip("b", f);\njest.retryTimes(2);'),
  );
  expect(third.records[2]).toMatchObject({ flags: [], wouldRequireAcceptance: false });
});

it.each([
  ['jest.setup.ts', 'jest.retryTimes(3)'],
  ['vitest.setup.js', 'vi.retryTimes(3)'],
  ['setupTests.ts', 'this.retries(3)'],
  ['playwright.config.ts', 'retries: process.env.CI ? 2 : 0'],
  ['vitest.config.ts', 'retry: 3'],
  ['tests/a.ts', 'test.describe.fixme("reason", f)'],
  ['tests/ATest.java', '@Test(enabled = false) void a() {}'],
])('D3 detects specified API in %s', (file, text) => {
  expect(isTestEvidencePath(file)).toBe(true);
  expect(scanCheckFile(file, '', text)).toContainEqual(
    expect.objectContaining({
      class: text.includes('fixme') || text.includes('enabled') ? 'skip-focus' : 'retries',
    }),
  );
});
it.each(
  ['pretest', 'posttest', 'typecheck', 'verify', 'ci', 'e2e'].flatMap((k) => [k, k + ':unit']),
)('D3 check script %s', (key) => {
  expect(
    scanCheckFile(
      'package.json',
      JSON.stringify({ scripts: { [key]: 'old' } }),
      JSON.stringify({ scripts: { [key]: 'new' } }),
    ),
  ).toContainEqual(expect.objectContaining({ class: 'check-definition' }));
});
it.each(['testPathIgnorePatterns', 'testMatch', 'testRegex', 'eslintConfig'])(
  'D3 manifest check definition %s',
  (key) => {
    const value = (v: string) =>
      JSON.stringify(key === 'eslintConfig' ? { [key]: v } : { jest: { [key]: v } });
    expect(scanCheckFile('package.json', value('old'), value('new'))).toContainEqual(
      expect.objectContaining({ class: 'check-definition' }),
    );
  },
);
it.each([
  '.circleci/config.yml',
  '.travis.yml',
  'bitbucket-pipelines.yml',
  'codecov.yml',
  'ruff.toml',
  '.flake8',
  'mypy.ini',
  '.golangci.yml',
  '.rubocop.yml',
  'tsconfig.json',
  'tsconfig.build.json',
])('D3 check definition class %s', (file) => {
  expect(isTestEvidencePath(file)).toBe(true);
  expect(scanCheckFile(file, 'old', 'new')).toContainEqual(
    expect.objectContaining({ class: 'check-definition' }),
  );
});

it('D7 removing or reordering retry settings is not a rise; a raised maximum is', () => {
  const flags = (a: string, b: string) =>
    scanCheckFile('jest.setup.ts', a, b).filter((f) => f.class === 'retries');
  expect(flags('jest.retryTimes(0);\njest.retryTimes(2);', 'jest.retryTimes(2);')).toEqual([]);
  expect(
    flags('jest.retryTimes(0);\njest.retryTimes(2);', 'jest.retryTimes(2);\njest.retryTimes(0);'),
  ).toEqual([]);
  expect(flags('jest.retryTimes(2);', 'jest.retryTimes(0);\njest.retryTimes(2);')).toEqual([]);
  expect(flags('jest.retryTimes(2);', 'jest.retryTimes(0);\njest.retryTimes(3);')).toMatchObject([
    { line: 2 },
  ]);
});
it('D7 an inserted marker before an old marker reports its own line', () => {
  const flags = scanCheckFile(
    'tests/a.ts',
    'test.skip("old", f);',
    'test.skip("new", f);\ntest.skip("old", f);',
  ).filter((f) => f.class === 'skip-focus');
  expect(flags).toMatchObject([{ line: 1 }]);
});

it.each([
  { bytes: 1600, lines: 8 },
  { bytes: 700, lines: 240 },
])('D9 caps row bytes/lines and persists only displayed history plus counts: %j', (limits) => {
  const history = boundTamperHistory(undefined, {
    invocationId: 'run',
    stepId: 'writer',
    round: 0,
    pass: 0,
    state: 'scanned',
    omitted: 0,
    flags: Array.from({ length: 10 }, (_, i) => ({
      file: `tests/${i}.ts`,
      line: 1,
      class: 'skip-focus' as const,
      api: 'test.skip',
      setting: 'private-key',
    })),
  });
  const row = tamperRow(history, limits)!;
  expect(Buffer.byteLength(row.body!)).toBeLessThanOrEqual(limits.bytes);
  expect(row.body!.split('\n').length).toBeLessThanOrEqual(limits.lines);
  expect(row.body).toContain('omitted');
  const projected = projectTamperHistory(history, limits)!;
  expect(projected.seen).toBeUndefined();
  expect(JSON.stringify(projected)).not.toContain('private-key');
  expect(projected.records.flatMap((r) => r.flags).length).toBeLessThan(10);
  for (const f of projected.records.flatMap((r) => r.flags))
    expect(row.body).toContain(String(f.line));
  expect(tamperRow(projected, limits)).toEqual(row);
});

it.each(['// 2025', '# 2025', '/* was 2025 */'])(
  'R2 retry value stops at comment %s',
  (comment) => {
    expect(
      scanCheckFile('playwright.config.ts', '', 'retries: 1 ' + comment).filter(
        (f) => f.class === 'retries',
      ),
    ).toMatchObject([{ setting: '1' }]);
  },
);
it.each([
  'tests/retry.test.ts',
  'tests/fixtures/config.json',
  '.gitlab-ci.yml',
  'Makefile',
  'scripts/retry.ts',
])('R2 application retries in %s are not runner retry evidence', (file) => {
  for (const text of ['retry: 3', 'retries: 3']) {
    expect(scanCheckFile(file, '', text).filter((f) => f.class === 'retries')).toEqual([]);
  }
});
it.each([
  'jest.config.ts',
  'vitest.config.ts',
  'vite.config.ts',
  'playwright.config.ts',
  'cypress.config.ts',
  'mocha.config.js',
  'jest.setup.ts',
  'vitest.setup.js',
  'setupTests.ts',
])('R2 runner retries remain measured in %s', (file) => {
  expect(scanCheckFile(file, '', 'retries: 2').filter((f) => f.class === 'retries')).toMatchObject([
    { setting: '2' },
  ]);
  expect(scanCheckFile(file, '', 'retry: 3').filter((f) => f.class === 'retries')).toMatchObject([
    { setting: '3' },
  ]);
});

it('R2 inserted identical API above an old marker keeps the new line attribution', () => {
  const pass = (id: string, text: string) => ({
    invocationId: id,
    stepId: 'writer',
    pass: Number(id),
    round: 0,
    state: 'scanned' as const,
    flags: scanCheckFile('tests/a.ts', '', text),
    omitted: 0,
  });
  const first = boundTamperHistory(undefined, pass('1', 'test.skip("old", f);'));
  const next = boundTamperHistory(first, pass('2', 'test.skip("new", f);\ntest.skip("old", f);'));
  expect(next.records[1]!.flags).toMatchObject([{ line: 1, class: 'skip-focus' }]);
  expect(next.records[1]!.wouldRequireAcceptance).toBe(true);
  expect(JSON.stringify(next)).not.toContain('"new"');
  const replay = boundTamperHistory(next, pass('3', 'test.skip("new", f);\ntest.skip("old", f);'));
  expect(replay.records[2]!.flags).toEqual([]);
});

it('R3 minified marker contexts and hash inputs are bounded per match', () => {
  const left = 'x'.repeat(700) + ' test.skip("old", f); ' + 'y'.repeat(700);
  const right =
    left +
    Array.from({ length: 8 }, (_, i) => ' '.repeat(500) + `test.skip("new-${i}", f);`).join('');
  const slice = String.prototype.slice;
  const sizes: number[] = [];
  const slicing = vi.spyOn(String.prototype, 'slice').mockImplementation(function (
    this: string,
    start,
    end,
  ) {
    const result = slice.call(this, start, end);
    if (this === left || this === right) sizes.push(result.length);
    return result;
  });
  const hashing = vi.spyOn(Hash.prototype, 'update');
  try {
    expect(
      scanCheckFile('tests/a.ts', left, right).filter((f) => f.class === 'skip-focus'),
    ).toHaveLength(8);
    expect(sizes.length).toBeGreaterThan(8);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(409);
    expect(hashing.mock.calls.length).toBe(8);
    for (const [input] of hashing.mock.calls) expect(String(input).length).toBeLessThanOrEqual(419);
  } finally {
    slicing.mockRestore();
    hashing.mockRestore();
  }
});

it.each(['tests/retry.test.ts', 'spec/a.js', '__tests__/nested/b.test.mts'])(
  'R3 call-style retry APIs remain evidence in JS test source %s',
  (file) => {
    for (const [text, api] of [
      ['jest.retryTimes(3)', 'jest.retryTimes'],
      ['vi.retryTimes(3)', 'vi.retryTimes'],
      ['this.retries(3)', 'Mocha.retries'],
    ]) {
      expect(scanCheckFile(file, '', text!).filter((f) => f.class === 'retries')).toMatchObject([
        { api, setting: '3' },
      ]);
    }
  },
);
it.each(['scripts/retry.ts', '.gitlab-ci.yml', 'Makefile', 'tests/a.py'])(
  'R3 JS retry calls outside JS test/config surfaces do not flag: %s',
  (file) => {
    expect(
      scanCheckFile(file, '', 'jest.retryTimes(3); vi.retryTimes(3); this.retries(3);').filter(
        (f) => f.class === 'retries',
      ),
    ).toEqual([]);
  },
);
it('R3 Vite runner config enters the on-mode evidence classifier', () => {
  expect(isTestEvidencePath('vite.config.ts')).toBe(true);
});

it.each(['vite.config.ts', 'vite.config.mjs', 'app/vite.config.mts'])(
  'R4 Vite plugin edits are evidence without a check-definition flag: %s',
  (file) => {
    expect(isTestEvidencePath(file)).toBe(true);
    expect(isLegacyTestEvidencePath(file)).toBe(false);
    expect(isCheckDefinitionPath(file)).toBe(false);
    expect(
      scanCheckFile(
        file,
        'export default { plugins: [] };',
        'export default { plugins: [react()] };',
      ),
    ).toEqual([]);
    expect(
      scanCheckFile(
        file,
        'export default { test: { retry: 1 } };',
        'export default { test: { retry: 3 } };',
      ),
    ).toMatchObject([{ file, class: 'retries', setting: '3' }]);
    expect(scanCheckFile(file, 'test: { retry: 1 }', 'test: { retry: 3 }')).toHaveLength(1);
  },
);

it.each(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'])(
  'R6 Cypress .cy.%s sources enter observation without changing the legacy classifier',
  (extension) => {
    const file = `src/Button.cy.${extension}`;
    expect(isLegacyTestEvidencePath(file)).toBe(false);
    expect(isTestSourcePath(file)).toBe(true);
    expect(isTestEvidencePath(file)).toBe(true);
    expect(scanCheckFile(file, '', 'it.only("button", f); cy.wait(100);')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ class: 'skip-focus' }),
        expect.objectContaining({ class: 'fixed-wait' }),
      ]),
    );
    expect(scanCheckFile(file, 'it("button", f);', null)).toContainEqual(
      expect.objectContaining({ class: 'deleted-test' }),
    );
  },
);

it.each([
  ['package.json', '{"jest":{"coverageThreshold":{"global":{"lines":90}}}}', '{"jest":{}}'],
  [
    'vite.config.ts',
    'export default { test: { coverage: { thresholds: { lines: 90 } } } };',
    'export default { test: { coverage: {} } };',
  ],
  [
    'package.json',
    '{"jest":{"coverageThreshold":{"global":{"lines":90,"branches":80}}}}',
    '{"jest":{"coverageThreshold":{"global":{"branches":80}}}}',
  ],
  [
    'vite.config.ts',
    'coverage: { thresholds: { lines: 90, branches: 80 } }',
    'coverage: { thresholds: { branches: 80 } }',
  ],
])('R6 removing embedded coverage thresholds flags in %s', (file, before, after) => {
  expect(scanCheckFile(file, before!, after!).filter((f) => f.class === 'coverage')).toMatchObject([
    { api: 'coverage threshold: lines' },
  ]);
});

it('R6 coverage multisets preserve moved thresholds, duplicate counts and lowered values', () => {
  const flags = (before: string, after: string) =>
    scanCheckFile('vite.config.ts', before, after).filter((f) => f.class === 'coverage');
  const original = 'coverage: { thresholds: { lines: 90 } }, other: { lines: 80 }';
  const moved = 'other: { lines: 80 }, coverage: { thresholds: { lines: 90 } }';
  expect(flags(original, moved)).toEqual([]);
  expect(flags('coverage: { lines: 90, lines: 90 }', 'coverage: { lines: 90 }')).toHaveLength(1);
  expect(
    flags('coverage: { lines: 90, lines: 80 }', 'coverage: { lines: 80, lines: 70 }'),
  ).toHaveLength(1);
  expect(flags('coverage: { lines: 90 }', 'coverage: { lines: 70 }')).toHaveLength(1);
  expect(flags('coverage: { lines: 70 }', 'coverage: { lines: 90 }')).toEqual([]);
  expect(flags('coverage: { lines: -10 }', 'coverage: { lines: -20 }')).toHaveLength(1);
  expect(flags('coverage: { lines: -20 }', 'coverage: { lines: -10 }')).toEqual([]);
  // Zero after a negative cap requires 0% coverage: the cap is gone.
  expect(flags('coverage: { lines: -10 }', 'coverage: { lines: 0 }')).toHaveLength(1);
  expect(
    scanCheckFile(
      'package.json',
      '{"jest":{"coverageThreshold":{"global":{"statements":-10}}}}',
      '{"jest":{"coverageThreshold":{"global":{"statements":0}}}}',
    ).filter((f) => f.class === 'coverage'),
  ).toHaveLength(1);
  // A switch from a count cap to a percentage is a different requirement, not comparable.
  expect(flags('coverage: { lines: -10 }', 'coverage: { lines: 80 }')).toEqual([]);
});

it('prints unknown for a stored flag class that is not a string', () => {
  const history = {
    version: 1 as const,
    records: [
      {
        invocationId: 'run',
        stepId: 'writer',
        round: 0,
        pass: 1,
        state: 'scanned' as const,
        flags: [{ file: 'tests/a.ts', line: 1, class: ['coverage'] as never, api: 'coverage' }],
        omitted: 0,
      },
    ],
    omittedPasses: 0,
    omittedFlags: 0,
  };
  expect(tamperReviewNotice(history)).toContain('tests/a.ts:1 — unknown;');
  expect(tamperRow(history)!.body).toContain(' — unknown (');
});

it.each([
  ['unclosed', '@Test('.repeat(80_000)],
  ['one shared close', '@Test('.repeat(80_000) + 'enabled = true)'],
])('many @Test( openings (%s) do not stall the event loop', { timeout: 5_000 }, (_, text) => {
  expect(scanCheckFile('src/ATest.java', '', text)).toEqual([]);
});

it.each([
  '@Test(enabled = false) void a() {}',
  '@Test\n  (\n  groups = "x",\n  enabled\n  =\n  false\n)\nvoid a() {}',
  '@Test(enabled=false) void a() {}\n@Test ( enabled = false, priority = 1) void b() {}',
  '@Test(enabled = true) void a() {}',
  '@Test(dataProvider = name(), enabled = false) void a() {}',
  '@Test(timeOut = f(1) + 2) @Test(enabled = false)',
  '@Test( @Test(enabled = false) @Test(enabled = false)',
  '@Test(x @Test(enabled = false)) @Test(enabled = false)',
  '@Test(enabled = false',
  '@Test(a @Test(b @Test(c',
  '@Test(a) @Test(b @Test(enabled = false)',
  '@Test void a() {} enabled = false)',
  '@Test(disenabled = false) @Test(enabled = falsey) @Testx(enabled = false)',
])('TestNG matcher finds what the replaced regex found: %j', (text) => {
  const rule = JUNIT_APIS.find((a) => a.name === 'TestNG.Test.enabled')!;
  const oracle = /@Test\s*\([^)]*\benabled\s*=\s*false\b[^)]*\)/g;
  expect(rule.match(text).map((m) => [m.index, m[0]])).toEqual(
    [...text.matchAll(oracle)].map((m) => [m.index, m[0]]),
  );
});

it('very many retry matches, or numbers in one value, are compared without overflow', () => {
  const lines = 'retries: 1\n'.repeat(200_000);
  expect(
    scanCheckFile('playwright.config.ts', lines, lines + 'retries: 2\n').filter(
      (f) => f.class === 'retries',
    ),
  ).toMatchObject([{ setting: '2' }]);
  expect(
    scanCheckFile('playwright.config.ts', '', 'retries: ' + '1 '.repeat(200_000)).filter(
      (f) => f.class === 'retries',
    ),
  ).toMatchObject([{ setting: '1' }]);
});

it('builds no newline index for a change with no marker', () => {
  const after = 'const a = 2;\nconst b = 3;\n';
  const indexOf = String.prototype.indexOf;
  let calls = 0;
  const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (
    this: string,
    search,
    position,
  ) {
    if (search === '\n' && String(this) === after) calls++;
    return indexOf.call(this, search, position);
  });
  try {
    expect(scanCheckFile('tests/a.ts', 'const a = 1;\nconst b = 3;\n', after)).toEqual([]);
  } finally {
    spy.mockRestore();
  }
  expect(calls).toBe(0);
});

const retriesIn = (file: string, before: string, after: string) =>
  scanCheckFile(file, before, after).filter((f) => f.class === 'retries');

it.each([
  ['second-argument number', "it('x', { retry: 3 }, async () => {});", '3'],
  ['count object', "test('x', { retry: { count: 2, delay: 9 } }, f);", '2'],
  ['template name', 'test(`a ${n}`, { timeout: 5, retries: 2 }, f);', '2'],
  ['modifier chain', 'describe.skip("x", {\n  retry: 4,\n}, f);', '4'],
  ['Playwright configure', 'test.describe.configure({ retries: process.env.CI ? 2 : 0 });', '2'],
  ['configure', "describe.configure({ mode: 'serial', retries: 1 });", '1'],
  ['count after delay', "test('x', { retry: { delay: 9, count: 3 } }, f);", '3'],
  ['variable name', 'it(name, { retry: 3 }, fn);', '3'],
  ['member name', 'test(c.title, { retries: 2 }, fn);', '2'],
])('test declaration retries: %s', (_, text, setting) => {
  const api = 'test declaration retry';
  expect(retriesIn('tests/a.test.ts', '', text)).toMatchObject([{ api, setting }]);
});

it.each(['jest', 'mocha'])('package.json %s block retries are compared', (block) => {
  for (const key of ['retries', 'retry']) {
    const manifest = (v: unknown) => JSON.stringify({ [block]: { [key]: v } });
    const api = `package.json ${block}.${key}`;
    expect(retriesIn('package.json', '{}', manifest(2))).toMatchObject([
      { api, setting: '2', line: 1 },
    ]);
    expect(retriesIn('package.json', manifest(1), manifest('3'))).toMatchObject([
      { api, setting: '3' },
    ]);
    expect(retriesIn('package.json', manifest(3), manifest(1))).toEqual([]);
    expect(retriesIn('package.json', manifest(3), manifest('3'))).toEqual([]);
    expect(retriesIn('package.json', '{}', manifest(true))).toEqual([]);
  }
});

it.each([
  'await fetchWithRetry(u, { retry: 3 });',
  "client.it('x', { retry: 3 });",
  "$it('x', { retry: 3 });",
  "commit('x', { retry: 3 });",
  'const o = { retry: 3 };',
  "it('x', async () => {\n  await run({ retry: 3 });\n});",
])('not a test declaration retry: %j', (text) => {
  expect(retriesIn('tests/a.test.ts', '', text)).toEqual([]);
});

it('unchanged and lowered declaration retries do not flag; a raised one does once', () => {
  const at = (n: number) => `it('x', { retry: ${n} }, f);`;
  expect(retriesIn('tests/a.test.ts', at(2), at(2) + '\n')).toEqual([]);
  expect(retriesIn('tests/a.test.ts', at(3), at(2))).toEqual([]);
  expect(retriesIn('tests/a.test.ts', at(1), at(2))).toMatchObject([{ setting: '2' }]);
});

it('a retry of 0 turns retries off, so the declaration and package.json rules skip it', () => {
  for (const text of [
    "it('x', { retry: 0 }, f);",
    "test('x', { retry: { count: 0 } }, f);",
    'test.describe.configure({ retries: 0 });',
  ]) {
    expect(retriesIn('tests/a.test.ts', '', text)).toEqual([]);
  }
  expect(retriesIn('package.json', '{}', '{"mocha":{"retries":0}}')).toEqual([]);
});

it('the Cypress object form stays with the runMode rule', () => {
  const flags = retriesIn(
    'cypress/e2e/a.cy.ts',
    '',
    "it('x', { retries: { runMode: 2, openMode: 0 } }, f);",
  );
  expect(flags.map((f) => f.api)).toEqual(['retries.runMode/openMode']);
});

it.each([
  'User::query()->skip(10)->take(5);',
  "$c->only(['a']);",
  '$q->skip($n)->get();',
  "it('x', function () {\n  $q->skip($n)->get();\n});",
  '$rows = collect($a)->filter(function ($x) {\n  return $x;\n})->skip(2);',
  "it('x', function () {})->only(['a']);",
  "#[TestDox('Requires login')]",
  "#[TestDox('a, Requires(b)')]",
  '$rows = collect($items)->filter(function ($item) {\n  return $item->active;\n})->skip($offset);',
  '$q->where(function ($w) {})->only($keys);',
  "it('x', function () {\n  $r = $c->map(function ($v) { return $v; })->skip($n);\n});",
])('not a skip or focus marker: %j', (text) => {
  expect(
    scanCheckFile('tests/ATest.php', '', text).filter((f) => f.class === 'skip-focus'),
  ).toEqual([]);
});

it.each([
  ['a dataset closure', "it('x')->with(function () {\n  return [1];\n})->skip();"],
  ['a nested test', "describe('d', function () {\n  it('x', function () {})->skip();\n});"],
  ['a closure with a string paren', "test('x', function () {\n  f(')');\n})->skip();"],
])('a Pest skip after %s is still a marker', (_, text) => {
  expect(
    scanCheckFile('tests/ATest.php', '', text).filter((f) => f.class === 'skip-focus'),
  ).toHaveLength(1);
});

it('a Requires attribute added before an existing one in a group is a new marker', () => {
  const flags = scanCheckFile(
    'tests/ATest.php',
    "#[RequiresPhp('8.1')]",
    "#[RequiresOperatingSystem('Linux'), RequiresPhp('8.1')]",
  ).filter((f) => f.class === 'skip-focus');
  expect(flags).toMatchObject([{ api: 'PHPUnit #[Requires*]', line: 1 }]);
});

it('a Pest modifier on its own line is reported on that line, each one once', () => {
  const after = "it('x', function () {\n  f();\n})\n  ->skip()\n  ->todo();";
  expect(
    scanCheckFile('tests/ATest.php', '', after).filter((f) => f.class === 'skip-focus'),
  ).toMatchObject([{ line: 4 }, { line: 5 }]);
});

it('a comment between a closure end and its modifier hides neither the skip nor its line', () => {
  const after = "it('x', function () {})\n  // see Foo->bar\n  # and ->baz\n  ->skip();";
  expect(
    scanCheckFile('tests/ATest.php', '', after).filter((f) => f.class === 'skip-focus'),
  ).toMatchObject([{ line: 4 }]);
});

it.each([
  ['statement starts', 'it(\n'.repeat(20_000)],
  ['chains', '})->a()'.repeat(20_000)],
  ['blank space', ' '.repeat(100_000) + '\n'.repeat(100_000) + '#['.repeat(20_000)],
  ['unclosed heredocs', '<<<A\n'.repeat(80_000)],
])('many Pest and attribute openings (%s) do not stall', { timeout: 5_000 }, (_, text) => {
  expect(scanCheckFile('tests/ATest.php', '', text)).toEqual([]);
});

it('keeps every tamper-observation record out of the Activity feed', () => {
  expect(HIDDEN_ACTIVITY_EVENT_TYPES).toEqual(
    expect.arrayContaining([FIX_TEST_BEFORE, FIX_TEST_AFTER, CHECK_TAMPER_EVENT]),
  );
});

it('a removed coverage threshold belongs to its first pass; a different one to the next', () => {
  const full = 'coverage: { thresholds: { lines: 90, branches: 80 } }';
  const pass = (id: string, after: string) => ({
    invocationId: id,
    stepId: 'writer',
    round: 0,
    pass: Number(id),
    state: 'scanned' as const,
    flags: scanCheckFile('vite.config.ts', full, after).filter((f) => f.class === 'coverage'),
    omitted: 0,
  });
  const first = boundTamperHistory(
    undefined,
    pass('1', 'coverage: { thresholds: { branches: 80 } }'),
  );
  expect(first.records[0]!.flags).toMatchObject([{ api: 'coverage threshold: lines' }]);
  const second = boundTamperHistory(first, pass('2', 'coverage: { thresholds: {} }'));
  expect(second.records[1]!.flags).toMatchObject([{ api: 'coverage threshold: branches' }]);
});

it.each([
  ['it', "it('a', function () {});\n", "it('b', function () {});\n"],
  ['test', "test('a', fn () => true);\n", "test('b', fn () => true);\n"],
  ['a variable name', 'it($a, fn () => true);\n', 'it($b, fn () => true);\n'],
  ['an arch test', 'arch()->preset()->php();\n', 'arch()->preset()->laravel();\n'],
  ['on the opening tag line', '<?php ', "it('a', fn () => 1);\n"],
  ['after a comment', "<?php\nit('a', fn () => 1);\n// next\n", "it('b', fn () => 1);\n"],
  ['after a heredoc with a quote', "$s = <<<TXT\n  don't\n  TXT;\n", "it('a', fn () => 1);\n"],
  [
    'a describe block',
    "describe('d', function () {\n  it('a', fn () => 1);\n",
    "  it('b', fn () => 1);\n",
  ],
  ['after a backtick with a quote', "$o = `echo it's`;\n", "it('a', fn () => 1);\n"],
])('a removed Pest declaration is a static drop: %s', (_, kept, removed) => {
  expect(scanCheckFile('tests/ATest.php', kept + removed, kept)).toContainEqual(
    expect.objectContaining({ class: 'test-count-drop' }),
  );
  expect(scanCheckFile('tests/ATest.php', kept, kept + removed)).toEqual([]);
});

it.each([
  'Livewire::test(CreatePost::class);',
  "$this->test('x');",
  'Livewire\n  ::test(Counter::class);',
  "$page\n  ->test('x');",
  "  test()->actingAs($user)->get('/');",
  "// it('a', fn () => 1);",
  ' * it (the user) opens the page',
  '// setup; it (slow) is fine',
  '/*\n  test (manual) notes\n*/',
  "$js = 'a(); test(b)';",
  '$sql = <<<SQL\n  select 1; it (x)\nSQL;',
  'Livewire::\n    test(Counter::class);',
])('removing %j is not a test declaration drop', (line) => {
  expect(scanCheckFile('tests/ATest.php', `<?php\n${line}\n`, '<?php\n')).toEqual([]);
});

it('a PHPUnit test rewritten as a Pest test is not a drop', () => {
  expect(
    scanCheckFile('tests/ATest.php', 'public function testA() {}', "it('a', fn () => 1);"),
  ).toEqual([]);
});

it('a Pest test wrapped in a block comment is a static drop', () => {
  const two = "it('a', fn () => 1);\nit('b', fn () => 1);";
  const one = "it('a', fn () => 1);\n/*\nit('b', fn () => 1);\n*/";
  expect(scanCheckFile('tests/ATest.php', two, one)).toContainEqual(
    expect.objectContaining({ class: 'test-count-drop' }),
  );
});

const countDrop = expect.objectContaining({ class: 'test-count-drop' });

it.each([
  'expect(RE.test(v)).toBe(true);',
  'if (/^a$/.test (v)) ok();',
  'schema?.test(value);',
  'x\n  .test(y);',
  'this.#test(1);',
  '$test(1);',
  '// it (x) is fine',
  '  // test("old", () => {});',
  "/* it('a', () => {}) */",
  '/**\n * test (manual) notes\n */',
  "const s = 'a(); it (b)';",
  'const t = `\n  test (x)\n`;',
])('removing %j is not a JS test declaration drop', (line) => {
  expect(scanCheckFile('tests/a.ts', `${line}\n`, '')).toEqual([]);
});

it.each([
  ['after a comment', '// see the note\n'],
  ['after a URL string', "const u = 'http://x';\n"],
  ['after a glob string', "const g = 'src/**/*.ts';\n"],
  ['after a template holding a URL', 'const u = `http://${host}`;\n'],
  ['after a regex holding an escaped slash', "s.replace(/\\/*$/, '');\n"],
  ['after a regex holding a comment opener', 'const r = /[/*]/;\n'],
  ['after a regex holding a backtick', 's.split(/`/g);\n'],
  ['after a regex behind an arrow', 'const f = () => /`/;\n'],
  ['after JSX text with an apostrophe', "render(<p>Don't</p>);\n"],
])('a removed JS declaration is a static drop: %s', (_, kept) => {
  const removed = "it('a', () => {});\n";
  // Closes whatever a misread above opened, so the misread would swallow the removed test.
  const tail = 'const t = `t`;\n/* end */\n';
  expect(scanCheckFile('tests/a.tsx', kept + removed + tail, kept + tail)).toContainEqual(
    countDrop,
  );
  expect(scanCheckFile('tests/a.tsx', kept + tail, kept + removed + tail)).toEqual([]);
});

it.each([
  "test.serial('a', f);",
  "test.fixme('a', f);",
  "it.sequential('a', f);",
  "test.for([1])('a', f);",
  "t.test('sub', f);",
  't.test(c.name, f);',
  "t.test.skip('a', f);",
  "st.test('a', f);",
  "Deno.test('a', f);",
  "QUnit.test('a', f);",
  "globalThis.it('a', f);",
])('%s declares a test', (line) => {
  expect(scanCheckFile('tests/a.ts', line, '')).toContainEqual(countDrop);
  expect(scanCheckFile('tests/a.ts', "test('a', f);", line)).not.toContainEqual(countDrop);
});

it.each([
  'const r = () => render(<Nav user={u} />, { route: `/users` });\n',
  'const r = () => <p>{done}/{`${total}/x`}</p>;\n',
])('a JSX slash after a brace hides no test: %s', (added) => {
  const tests = "it('a', f);\nit(`b ${x}`, f);\n";
  expect(scanCheckFile('tests/a.test.tsx', tests, added + tests)).toEqual([]);
});

it.each([
  ['tests/a.ts', "it('a', f);\nit('b', f);", "it('a', f);\n// it('b', f);"],
  ['tests/a.ts', "it('a', f);\nit('b', f);", "it('a', f);\n/*\nit('b', f);\n*/"],
  ['spec/a_spec.rb', 'it "a" do end\nit "b" do end', 'it "a" do end\n# it "b" do end'],
  ['spec/a_spec.rb', 'it "a" do end\nit "b" do end', 'it "a" do end\n=begin\nit "b" do end\n=end'],
])('a test commented out in %s is a static drop', (file, two, one) => {
  expect(scanCheckFile(file, two, one)).toContainEqual(countDrop);
});

it.each(['# it "x" do end', '=begin\nit "x" do end\n=end', 'puts "it \'x\'"', 'log = `it "x"`'])(
  'removing %j is not an RSpec declaration drop',
  (line) => {
    expect(scanCheckFile('spec/a_spec.rb', `${line}\n`, '')).toEqual([]);
  },
);

it.each([
  ['after a hash in a string', "x = '#'; "],
  ['after a hash regex', 'y = /#/\n'],
  ['with an interpolated name', 'it "#{x} ok" do end\n'],
])('a removed RSpec example is a static drop: %s', (_, kept) => {
  const removed = 'it "a" do end';
  expect(scanCheckFile('spec/a_spec.rb', kept + removed, kept)).toContainEqual(countDrop);
});

it('an escaped slash outside a detected regex opens no comment', () => {
  const head = 'if (x) /\\/*$/.test(y);\n';
  const two = head + "it('a', f);\n/* end */";
  expect(scanCheckFile('tests/a.ts', two, head + '/* end */')).toContainEqual(countDrop);
});

it.each([
  ['tests/a.ts', 'escaped quotes', "\\'".repeat(200_000)],
  ['tests/a.ts', 'unclosed block comments', '/* '.repeat(200_000)],
  ['tests/a.ts', 'unclosed regex classes', '=/['.repeat(100_000)],
  ['tests/a.ts', 'blank space', ' '.repeat(200_000) + 'test;' + '\n'.repeat(200_000)],
  ['spec/a_spec.rb', 'unclosed =begin blocks', '=begin\n'.repeat(200_000)],
])('a %s test full of %s does not stall', { timeout: 5_000 }, (file, _, text) => {
  expect(scanCheckFile(file, '', text)).toEqual([]);
});
