import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  VERIFY_LIMITS,
  VerifyRefusal,
  validateVerificationPlan,
  type VerificationPlan,
  type VerifyLimits,
} from '../src/benchmark/verify-plan.js';

type Raw = Record<string, any>;
const hex = () => randomBytes(32).toString('hex');

function buildPlan(over: Raw = {}): Raw {
  return {
    schemaVersion: 1,
    image: `sha256:${hex()}`,
    restore: { 'tests/FooTest.php': '<?php // foo', 'tests/bootstrap.php': '<?php' },
    protectedDirs: ['tests'],
    hidden: { 'hidden/BarTest.php': '<?php // bar' },
    vendor: { path: 'vendor', treeSha256: hex() },
    runner: 'vendor/phpunit/phpunit/phpunit',
    lint: ['src/Foo.php'],
    suites: [
      {
        id: 'public',
        mount: 'candidate',
        target: 'tests/FooTest.php',
        expect: ['tests/FooTest.php::testFoo', 'tests/FooTest.php::testBar'],
      },
      { id: 'hiddenSuite', mount: 'grading', target: 'hidden', expect: ['hidden/BarTest.php'] },
    ],
    commands: [{ id: 'check', argv: ['vendor/bin/check.php', '--flag', 'value'] }],
    forbidden: { marker: { tests: ['tests/FooTest.php::testFoo'], paths: ['src/x.php'] } },
    ...over,
  };
}

function code(raw: unknown, limits?: Partial<VerifyLimits>): string {
  try {
    validateVerificationPlan(raw, limits);
  } catch (err) {
    expect(err).toBeInstanceOf(VerifyRefusal);
    return (err as VerifyRefusal).code;
  }
  return 'passed';
}
const withRestore = (extra: Raw) => buildPlan({ restore: { ...buildPlan().restore, ...extra } });
const withHidden = (extra: Raw) => buildPlan({ hidden: { ...buildPlan().hidden, ...extra } });

describe('valid plan', () => {
  it('passes, is not aliased to the input and is deeply frozen', () => {
    const raw = buildPlan();
    const plan: VerificationPlan = validateVerificationPlan(raw);
    expect(plan.restore['tests/FooTest.php']).toBe('<?php // foo');
    expect(plan).not.toBe(raw);
    expect(plan.restore).not.toBe(raw.restore);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.restore)).toBe(true);
    expect(Object.isFrozen(plan.suites[0]!.expect)).toBe(true);
    raw.restore['tests/FooTest.php'] = 'changed';
    expect(plan.restore['tests/FooTest.php']).toBe('<?php // foo');
  });
  it('refusal message is fixed and carries no input text', () => {
    const bad = `../${randomBytes(6).toString('hex')}`;
    try {
      validateVerificationPlan(withRestore({ [bad]: 'x' }));
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('Verification refused: unsafe_path');
      expect((err as Error).message).not.toContain(bad);
    }
  });
  it('limits are frozen', () => {
    expect(Object.isFrozen(VERIFY_LIMITS)).toBe(true);
    expect(VERIFY_LIMITS).toMatchObject({ files: 512, suites: 16, jsonBytes: 12 * 1024 * 1024 });
  });
});

describe('schema', () => {
  it.each([
    ['non-object', 'plan'],
    ['array', []],
    ['unknown field', buildPlan({ extra: 1 })],
    ['schemaVersion 2', buildPlan({ schemaVersion: 2 })],
    ['short image', buildPlan({ image: 'sha256:abc' })],
    ['tagged image', buildPlan({ image: 'php:8.3' })],
    ['vendor path', buildPlan({ vendor: { path: 'lib', treeSha256: hex() } })],
    ['vendor hash', buildPlan({ vendor: { path: 'vendor', treeSha256: 'zz' } })],
    ['unknown forbidden class', buildPlan({ forbidden: { nope: {} } })],
    ['non-string file', buildPlan({ restore: { 'tests/FooTest.php': 5 } })],
    ['bad mount', buildPlan({ suites: [{ id: 'a', mount: 'host', target: 't', expect: [] }] })],
  ])('refuses %s as invalid_plan', (_n, raw) => {
    expect(code(raw)).toBe('invalid_plan');
  });
  it('accepts an absent forbidden class set', () => {
    expect(code(buildPlan({ forbidden: {} }))).toBe('passed');
  });
});

describe('path smuggling', () => {
  const bad = [
    '../x',
    'a/../x',
    '/abs',
    'a\\b',
    'a\0b',
    'a:b',
    '-opt',
    '-x/y',
    '.git/x',
    '.env',
    '%2e%2e/x',
    'a//b',
    './a',
    '.haive/x',
    '.haive-data/x',
    'node_modules/x',
    'Node_Modules/x',
  ];
  it.each(bad)('restore key %j is unsafe_path', (p) => {
    expect(code(withRestore({ [p]: 'x' }))).toBe('unsafe_path');
  });
  it.each(bad)('hidden key %j is unsafe_path', (p) => {
    expect(code(withHidden({ [p]: 'x' }))).toBe('unsafe_path');
  });
  it.each(['vendor/x', 'Vendor/x', 'vendor'])(
    'vendor at depth 0 (%j) is refused in restore and hidden',
    (p) => {
      expect(code(withRestore({ [p]: 'x' }))).toBe('unsafe_path');
      expect(code(withHidden({ [p]: 'x' }))).toBe('unsafe_path');
    },
  );
  it('negative: vendor deeper than depth 0 and an inner dash pass', () => {
    expect(code(withRestore({ 'tests/vendor/x.php': 'x', 'tests/-opt.php': 'x' }))).toBe('passed');
  });
  it('other path fields are checked too', () => {
    expect(code(buildPlan({ protectedDirs: ['../tests'] }))).toBe('unsafe_path');
    expect(code(buildPlan({ protectedDirs: ['-tests'] }))).toBe('unsafe_path');
    expect(code(buildPlan({ runner: '/usr/bin/php' }))).toBe('unsafe_path');
    expect(code(buildPlan({ runner: '-phpunit' }))).toBe('unsafe_path');
    expect(code(buildPlan({ runner: 'src/Evil.php' }))).toBe('unsafe_path');
    expect(code(buildPlan({ runner: 'Vendor/bin/phpunit' }))).toBe('unsafe_path');
    expect(code(buildPlan({ lint: ['../src/Foo.php'] }))).toBe('unsafe_path');
    expect(
      code(buildPlan({ commands: [{ id: 'check', argv: ['../vendor/bin/check.php'] }] })),
    ).toBe('unsafe_path');
    expect(code(buildPlan({ commands: [{ id: 'check', argv: ['-vendor/bin/check.php'] }] }))).toBe(
      'unsafe_path',
    );
    expect(code(buildPlan({ forbidden: { marker: { paths: ['../x'] } } }))).toBe('unsafe_path');
    expect(
      code(
        buildPlan({
          suites: [{ id: 'a', mount: 'candidate', target: '../tests/FooTest.php', expect: [] }],
        }),
      ),
    ).toBe('unsafe_path');
    expect(
      code(
        buildPlan({
          suites: [
            {
              id: 'a',
              mount: 'candidate',
              target: 'tests/FooTest.php',
              expect: ['../tests/FooTest.php::testFoo'],
            },
          ],
        }),
      ),
    ).toBe('unsafe_path');
  });
  it('negative: a runner and a plain script under vendor pass', () => {
    expect(code(buildPlan({ runner: 'vendor/bin/phpunit' }))).toBe('passed');
  });
});

describe('collisions', () => {
  it.each([
    ['mixed case in restore', withRestore({ 'Tests/A.php': 'x', 'tests/a.php': 'x' })],
    ['mixed case in hidden', withHidden({ 'Hidden/A.php': 'x', 'hidden/a.php': 'x' })],
    ['restore against hidden', withHidden({ 'TESTS/footest.php': 'x' })],
    ['NFC equivalents', withRestore({ 'café.php': 'x', 'café.php': 'x' })],
    ['file against its directory', withRestore({ 'tests/Foo': 'x', 'tests/Foo/Bar.php': 'x' })],
    [
      'file against directory case-insensitively',
      withRestore({ 'tests/Foo': 'x', 'tests/foo/Bar.php': 'x' }),
    ],
    ['restore file against hidden dir', withHidden({ 'tests/FooTest.php/inner.php': 'x' })],
  ])('%s is path_collision', (_n, raw) => {
    expect(code(raw)).toBe('path_collision');
  });
  it('negative: distinct names and sibling directories pass', () => {
    expect(
      code(
        withRestore({
          'tests/Foo': 'x',
          'tests/Foo2/Bar.php': 'x',
          'café.php': 'x',
          'cafes.php': 'x',
        }),
      ),
    ).toBe('passed');
  });
});

describe('names, suites and refs', () => {
  const suite = (over: Raw) => ({
    id: 'public',
    mount: 'candidate',
    target: 'tests/FooTest.php',
    expect: ['tests/FooTest.php::testFoo'],
    ...over,
  });
  const only = (suites: Raw[]) => buildPlan({ suites, forbidden: {} });
  const forbid = (tests: string[]) => ({ forbidden: { marker: { tests } } });
  it.each(['../x', 'a/b', '.hidden', '', 'a b', 'x'.repeat(65)])(
    'suite id %j is unsafe_name',
    (id) => {
      expect(code(buildPlan({ suites: [suite({ id })] }))).toBe('unsafe_name');
    },
  );
  it('command argv[0] must be trusted bytes: vendor, or exactly a restore key', () => {
    const cmd = (argv0: string, over: Raw = {}) =>
      buildPlan({ commands: [{ id: 'check', argv: [argv0] }], ...over });
    expect(code(cmd('bin/check.php'))).toBe('unknown_ref');
    expect(code(cmd('src/Foo.php'))).toBe('unknown_ref');
    expect(code(cmd('vendor/bin/check.php'))).toBe('passed');
    expect(code(cmd('tests/bootstrap.php'))).toBe('passed');
    expect(code(cmd('tests/other/x.php'))).toBe('unknown_ref');
    expect(
      code(cmd('bin/check.php', { restore: { ...buildPlan().restore, 'bin/check.php': '<?php' } })),
    ).toBe('passed');
  });
  it('the expected id count is capped at 256 across all suites', () => {
    const many = (n: number) =>
      buildPlan({
        suites: [
          {
            id: 'public',
            mount: 'candidate',
            target: 'tests/FooTest.php',
            expect: Array.from({ length: n }, (_, i) => `tests/FooTest.php::t${i}`),
          },
        ],
        forbidden: {},
      });
    expect(VERIFY_LIMITS.ids).toBe(256);
    expect(code(many(256))).toBe('passed');
    expect(code(many(257))).toBe('limit');
  });
  it('command id and argument names are checked', () => {
    expect(code(buildPlan({ commands: [{ id: '../x', argv: ['vendor/bin/check.php'] }] }))).toBe(
      'unsafe_name',
    );
    expect(
      code(buildPlan({ commands: [{ id: 'ok', argv: ['vendor/bin/check.php', 'a\0b'] }] })),
    ).toBe('unsafe_name');
    expect(code(buildPlan({ commands: [{ id: 'ok', argv: [] }] }))).toBe('invalid_plan');
  });
  it('duplicate ids are refused, also case-insensitively', () => {
    expect(code(buildPlan({ suites: [suite({}), suite({ id: 'Public', expect: [] })] }))).toBe(
      'unsafe_name',
    );
    expect(
      code(
        buildPlan({
          commands: [
            { id: 'a', argv: ['b.php'] },
            { id: 'A', argv: ['b.php'] },
          ],
        }),
      ),
    ).toBe('unsafe_name');
    expect(
      code(
        buildPlan({
          suites: [suite({ expect: ['tests/FooTest.php::testFoo', 'tests/FooTest.php::testfoo'] })],
        }),
      ),
    ).toBe('unsafe_name');
    expect(
      code(
        buildPlan({
          suites: [suite({ expect: ['tests/FooTest.php::testFoo', 'tests/FooTest.php::testFoo'] })],
        }),
      ),
    ).toBe('unsafe_name');
  });
  it('test names are 1-200 single-line characters without controls', () => {
    for (const name of ['', 'x'.repeat(201), 'a\nb', 'a\0b', 'a\tb']) {
      expect(code(buildPlan({ suites: [suite({ expect: [`tests/FooTest.php::${name}`] })] }))).toBe(
        'unsafe_name',
      );
    }
  });
  it('negative: boundary names and a name containing :: pass', () => {
    const id = (name: string) => `tests/FooTest.php::${name}`;
    expect(
      code(
        only([suite({ expect: [id('x'), id('y'.repeat(200)), id('a::b c (with data set #1)')] })]),
      ),
    ).toBe('passed');
  });
  it('a candidate target outside restore and protectedDirs is unknown_ref', () => {
    expect(code(buildPlan({ suites: [suite({ target: 'tests2/FooTest.php', expect: [] })] }))).toBe(
      'unknown_ref',
    );
    expect(code(buildPlan({ suites: [suite({ target: 'src/Foo.php', expect: [] })] }))).toBe(
      'unknown_ref',
    );
    expect(code(buildPlan({ suites: [suite({ target: 'testsX', expect: [] })] }))).toBe(
      'unknown_ref',
    );
  });
  it('negative: a candidate target under a protected dir passes', () => {
    expect(code(only([suite({ target: 'tests/sub', expect: [] })]))).toBe('passed');
    expect(code(only([suite({ target: 'tests', expect: [] })]))).toBe('passed');
  });
  it('a grading target must be a hidden key or a prefix of hidden keys', () => {
    const grading = (target: string) => suite({ id: 'g', mount: 'grading', target, expect: [] });
    expect(code(buildPlan({ suites: [grading('tests/FooTest.php')] }))).toBe('unknown_ref');
    expect(code(buildPlan({ suites: [grading('hid')] }))).toBe('unknown_ref');
    expect(code(only([grading('hidden/BarTest.php')]))).toBe('passed');
    expect(code(only([grading('hidden')]))).toBe('passed');
  });
  it('an expected id must name a restore key (candidate) or hidden key (grading)', () => {
    expect(code(buildPlan({ suites: [suite({ expect: ['tests/Other.php::testX'] })] }))).toBe(
      'unknown_ref',
    );
    expect(code(buildPlan({ suites: [suite({ expect: ['hidden/BarTest.php::testX'] })] }))).toBe(
      'unknown_ref',
    );
    expect(
      code(
        buildPlan({
          suites: [
            suite({
              id: 'g',
              mount: 'grading',
              target: 'hidden',
              expect: ['tests/FooTest.php::testFoo'],
            }),
          ],
        }),
      ),
    ).toBe('unknown_ref');
    expect(
      code(
        only([
          suite({
            id: 'g',
            mount: 'grading',
            target: 'hidden',
            expect: ['hidden/BarTest.php::testX'],
          }),
        ]),
      ),
    ).toBe('passed');
  });
  it('a forbidden test ref must be a declared expected id', () => {
    expect(code(buildPlan(forbid(['tests/FooTest.php::testMissing'])))).toBe('unknown_ref');
    expect(code(buildPlan(forbid(['tests/FooTest.php'])))).toBe('unknown_ref');
    expect(code(buildPlan(forbid(['tests/FooTest.php::testBar'])))).toBe('passed');
    expect(code(buildPlan(forbid(['hidden/BarTest.php'])))).toBe('passed');
  });
});

describe('limits and bounded walk', () => {
  const tight = (limits: Partial<VerifyLimits>) => code(buildPlan(), limits);
  it.each([
    ['files', { files: 2 }],
    ['fileBytes', { fileBytes: 5 }],
    ['totalBytes', { totalBytes: 20 }],
    ['suites', { suites: 1 }],
    ['ids', { ids: 2 }],
    ['lint', { lint: 0 }],
    ['commands', { commands: 0 }],
    ['argv', { argv: 2 }],
    ['argvBytes', { argvBytes: 4 }],
    ['protectedDirs', { protectedDirs: 0 }],
    ['jsonBytes', { jsonBytes: 100 }],
    ['depth', { depth: 2 }],
  ] as const)('%s over its limit is refused as limit', (_n, limits) => {
    expect(tight(limits)).toBe('limit');
  });
  it('negative: the same plan at exactly the boundary passes', () => {
    expect(
      tight({ files: 3, suites: 2, ids: 3, lint: 1, commands: 1, argv: 3, protectedDirs: 1 }),
    ).toBe('passed');
    expect(tight({ fileBytes: '<?php // foo'.length, argvBytes: 20 })).toBe('passed');
  });
  it('multi-byte content is counted in UTF-8 bytes', () => {
    const raw = buildPlan({
      restore: { ...buildPlan().restore, 'tests/FooTest.php': '€'.repeat(5) },
    });
    expect(code(raw, { fileBytes: 14 })).toBe('limit');
    expect(code(raw, { fileBytes: 15 })).toBe('passed');
  });
  it('deep nesting is refused by the bounded walk before zod', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(code(buildPlan({ restore: { a: deep } }))).toBe('limit');
  });
  it('an oversized unknown field is a limit, not a schema error, under a small cap', () => {
    const raw = buildPlan({ junk: 'x'.repeat(500) });
    expect(code(raw, { jsonBytes: 300 })).toBe('limit');
    expect(code(raw)).toBe('invalid_plan');
  });
  it('non-JSON values are invalid_plan', () => {
    expect(code(buildPlan({ restore: { 'tests/FooTest.php': undefined } }))).toBe('invalid_plan');
    expect(code(buildPlan({ restore: { 'tests/FooTest.php': 1n } }))).toBe('invalid_plan');
    const cyclic: Raw = buildPlan();
    cyclic.self = cyclic;
    expect(code(cyclic)).toBe('invalid_plan');
  });
});
