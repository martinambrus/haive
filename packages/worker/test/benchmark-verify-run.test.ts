import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bounded, recordedResultSchema } from '@haive/module-benchmarks/graders';
import {
  VERIFY_LIMITS,
  VerifyRefusal,
  validateVerificationPlan,
} from '../src/benchmark/verify-plan.js';
import type { JunitCase } from '../src/benchmark/verify-report.js';
import {
  assembleRecorded,
  buildInvocations,
  splitLintPaths,
  verifyDockerArgs,
  type Invocation,
  type InvocationResult,
} from '../src/benchmark/verify-run.js';

const hex = () => randomBytes(32).toString('hex');
const IMAGE = `sha256:${hex()}`;

function buildPlan(over: Record<string, any> = {}) {
  return validateVerificationPlan({
    schemaVersion: 1,
    image: IMAGE,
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
  });
}

const labels = { 'haive.benchmark.owner': 'owner-1', 'haive.install': 'install-1' };
function argsFor(inv: Invocation, over: Record<string, any> = {}): string[] {
  return verifyDockerArgs({
    name: 'sb-s4-php-abc',
    cidFile: '/scratch/cid',
    image: IMAGE,
    candidate: '/scratch/candidate',
    grading: '/scratch/grading',
    vendor: '/scratch/vendor',
    report: '/scratch/report',
    labels,
    invocation: inv,
    ...over,
  });
}
const flagValues = (args: string[], flag: string) =>
  args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));
const plan = buildPlan();
const invs = buildInvocations(plan, []);
const find = (kind: Invocation['kind'], id: string) =>
  invs.find((i) => i.kind === kind && i.id === id)!;

describe('buildInvocations', () => {
  it('builds suite, lint and command command lines in order', () => {
    expect(invs.map((i) => `${i.kind}:${i.id}`)).toEqual([
      'suite:public',
      'suite:hiddenSuite',
      'lint:src/Foo.php',
      'command:check',
    ]);
    expect(find('suite', 'public').php).toEqual([
      '-d',
      'display_errors=stderr',
      'vendor/phpunit/phpunit/phpunit',
      '--no-configuration',
      '--do-not-cache-result',
      '--bootstrap',
      'vendor/autoload.php',
      '--log-junit',
      '/report/junit.xml',
      '/candidate/tests/FooTest.php',
    ]);
    const hidden = find('suite', 'hiddenSuite');
    expect(hidden.php.at(-1)).toBe('/grading/hidden');
    expect(hidden.mountRoot).toBe('/grading');
    expect(hidden.reportFile).toBe('junit.xml');
    expect(find('lint', 'src/Foo.php').php).toEqual(['-l', '/candidate/src/Foo.php']);
    expect(find('lint', 'src/Foo.php').reportFile).toBeNull();
    expect(find('command', 'check').php).toEqual([
      '-d',
      'display_errors=stderr',
      'vendor/bin/check.php',
      '--flag',
      'value',
    ]);
  });

  it('merges dynamic lint paths: unique and sorted after plan paths', () => {
    const out = buildInvocations(plan, ['src/B.php', 'src/Foo.php', 'src/A.php', 'src/B.php']);
    expect(out.filter((i) => i.kind === 'lint').map((i) => i.id)).toEqual([
      'src/A.php',
      'src/B.php',
      'src/Foo.php',
    ]);
    expect(out.at(-1)!.kind).toBe('command');
  });

  it('refuses unsafe dynamic lint paths and accepts a clean twin', () => {
    expect(() => buildInvocations(plan, ['src/ok.php'])).not.toThrow();
    expect(() => buildInvocations(plan, ['-x.php', 'src/a%20.php'])).not.toThrow();
    for (const bad of [
      '.haive/x.php',
      'node_modules/x.php',
      '../x.php',
      'vendor/x.php',
      'Vendor/x.php',
      '/abs.php',
      '',
    ]) {
      try {
        buildInvocations(plan, [bad]);
        expect.unreachable(bad);
      } catch (err) {
        expect(err).toBeInstanceOf(VerifyRefusal);
        expect((err as VerifyRefusal).code).toBe('unsafe_path');
      }
    }
  });

  it('splitLintPaths separates unsafe paths, deduplicated and code-point sorted', () => {
    const unsafe = ['.haive-data/a.php', 'vendor/x.php', 'a:b.php', 'src/a\x01b.php'];
    const lintable = ['-a.php', 'src/100%.php'];
    const got = splitLintPaths([
      'src/b.php',
      ...unsafe,
      ...lintable,
      'src/a.php',
      'src/b.php',
      unsafe[0]!,
    ]);
    expect(got.safe).toEqual(['-a.php', 'src/100%.php', 'src/a.php', 'src/b.php']);
    expect(got.unsafe).toEqual([...unsafe].sort());
    expect(splitLintPaths([])).toEqual({ safe: [], unsafe: [] });
    expect(splitLintPaths(['\u{1F600}.php', '\uFF5E.php']).safe).toEqual([
      '\uFF5E.php',
      '\u{1F600}.php',
    ]);
  });

  it('refuses more than the injected dynamic lint paths not already in the plan', () => {
    const paths = (n: number) => Array.from({ length: n }, (_, i) => `src/g${i}.php`);
    const limit = 2;
    expect(() => buildInvocations(plan, paths(2), new Set(), limit)).not.toThrow();
    expect(() =>
      buildInvocations(plan, [...paths(2), 'src/Foo.php'], new Set(), limit),
    ).not.toThrow();
    try {
      buildInvocations(plan, paths(3), new Set(), limit);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(VerifyRefusal);
      expect((err as VerifyRefusal).code).toBe('limit');
    }
  });

  it('keeps the default dynamic lint limit at 64', () => {
    expect(VERIFY_LIMITS.lint).toBe(64);
  });

  it('re-validates the plan', () => {
    expect(() => buildInvocations({ ...plan, schemaVersion: 2 } as any, [])).toThrow(VerifyRefusal);
  });

  it('never yields an option-like target', () => {
    for (const inv of invs.filter((i) => i.kind === 'suite'))
      expect(inv.php.at(-1)!.startsWith('/')).toBe(true);
  });
});

describe('dropped lint paths', () => {
  const dropped = new Set(['tests/New.php', 'src/Foo.php']);
  const built = buildInvocations(plan, ['tests/New.php', 'src/Foo.php', 'src/Other.php'], dropped);
  const lint = (id: string) => built.find((i) => i.kind === 'lint' && i.id === id)!;

  it('lints a dropped path from /dropped and keeps plan.lint and kept paths on /candidate', () => {
    expect(lint('tests/New.php')).toMatchObject({
      mount: 'dropped',
      mountRoot: '/dropped',
      php: ['-l', '/dropped/tests/New.php'],
    });
    expect(lint('src/Foo.php').php).toEqual(['-l', '/candidate/src/Foo.php']);
    expect(lint('src/Foo.php').mount).toBe('candidate');
    expect(lint('src/Other.php').php).toEqual(['-l', '/candidate/src/Other.php']);
  });

  it('adds the readonly /dropped mount to the dropped lint only', () => {
    const mounts = (inv: Invocation) =>
      flagValues(argsFor(inv, { dropped: '/scratch/dropped' }), '--mount');
    expect(mounts(lint('tests/New.php'))).toContain(
      'type=bind,src=/scratch/dropped,dst=/dropped,readonly',
    );
    for (const inv of built.filter((i) => i.id !== 'tests/New.php'))
      expect(mounts(inv).some((m) => m.includes('/dropped'))).toBe(false);
  });

  it('refuses a dropped lint without the dropped root, and an unsafe one', () => {
    expect(() => argsFor(lint('tests/New.php'))).toThrow(VerifyRefusal);
    try {
      argsFor(lint('tests/New.php'), { dropped: '/scratch/x,y' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(VerifyRefusal);
    }
    try {
      argsFor(lint('tests/New.php'), { dropped: '/scratch/a=b' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(VerifyRefusal);
    }
  });
});

describe('verifyDockerArgs', () => {
  const common = (args: string[]) => {
    expect(args[0]).toBe('run');
    expect(args).toContain('--read-only');
    expect(flagValues(args, '--network')).toEqual(['none']);
    expect(flagValues(args, '--user')).toEqual(['65534:65534']);
    expect(flagValues(args, '--cap-drop')).toEqual(['ALL']);
    expect(flagValues(args, '--security-opt')).toEqual(['no-new-privileges']);
    expect(flagValues(args, '--pull')).toEqual(['never']);
    expect(flagValues(args, '--memory')).toEqual(['512m']);
    expect(flagValues(args, '--memory-swap')).toEqual(['512m']);
    expect(flagValues(args, '--pids-limit')).toEqual(['64']);
    expect(flagValues(args, '--entrypoint')).toEqual(['php']);
    expect(flagValues(args, '--log-driver')).toEqual(['none']);
    expect(flagValues(args, '--ulimit')).toContain('fsize=33554432:33554432');
    expect(flagValues(args, '--label')).toEqual([
      'haive.benchmark.owner=owner-1',
      'haive.install=install-1',
    ]);
    for (const banned of [
      '--rm',
      '--privileged',
      '-v',
      '--volume',
      '--env',
      '-e',
      '--add-host',
      '-p',
      '--publish',
      '--cap-add',
      '--device',
    ])
      expect(args).not.toContain(banned);
    expect(flagValues(args, '--network')).not.toContain('host');
    const mounts = flagValues(args, '--mount');
    const vendor = mounts.find((m) => m.includes('dst=/candidate/vendor'))!;
    expect(vendor).toBe('type=bind,src=/scratch/vendor,dst=/candidate/vendor,readonly');
    return mounts;
  };

  it('candidate suite: one writable report file mount only, no grading', () => {
    const inv = find('suite', 'public');
    const args = argsFor(inv);
    const mounts = common(args);
    expect(mounts.filter((m) => !m.endsWith(',readonly'))).toEqual([
      'type=bind,src=/scratch/report,dst=/report/junit.xml',
    ]);
    expect(mounts.some((m) => m.includes('dst=/grading'))).toBe(false);
    expect(mounts).toContain('type=bind,src=/scratch/candidate,dst=/candidate,readonly');
    expect(args.slice(-inv.php.length - 1)).toEqual([IMAGE, ...inv.php]);
  });

  it('grading suite mounts /grading read-only and the report', () => {
    const inv = find('suite', 'hiddenSuite');
    const args = argsFor(inv);
    const mounts = common(args);
    expect(mounts).toContain('type=bind,src=/scratch/grading,dst=/grading,readonly');
    expect(mounts.filter((m) => !m.endsWith(',readonly'))).toHaveLength(1);
    expect(args.slice(-inv.php.length - 1)).toEqual([IMAGE, ...inv.php]);
  });

  it('lint and command: everything read-only, no report, no grading', () => {
    for (const inv of [find('lint', 'src/Foo.php'), find('command', 'check')]) {
      const args = argsFor(inv);
      const mounts = common(args);
      expect(mounts.every((m) => m.endsWith(',readonly'))).toBe(true);
      expect(mounts.some((m) => m.includes('dst=/report') || m.includes('dst=/grading'))).toBe(
        false,
      );
      expect(args.slice(-inv.php.length - 1)).toEqual([IMAGE, ...inv.php]);
    }
  });

  it('refuses mount-option injection, bad labels and an unpinned image; clean twins pass', () => {
    const inv = find('suite', 'hiddenSuite');
    expect(() => argsFor(inv)).not.toThrow();
    const cases: Record<string, any>[] = [
      { candidate: '/a,b' },
      { candidate: '/a\nb' },
      { candidate: '/a\0b' },
      { candidate: '/a=b' },
      { vendor: '/v,readonly=false' },
      { report: '/r,src=/etc' },
      { grading: '/g=x' },
      { labels: { 'k,x': 'v' } },
      { labels: { k: 'v,w' } },
      { labels: { k: 'v\nw' } },
      { labels: { k: 'v\0' } },
      { image: 'php:8.3' },
      { image: 'sha256:abc' },
    ];
    for (const over of cases) {
      try {
        argsFor(inv, over);
        expect.unreachable(JSON.stringify(over));
      } catch (err) {
        expect(err).toBeInstanceOf(VerifyRefusal);
        expect((err as VerifyRefusal).code).toBe('unsafe_path');
      }
    }
    // a label value may carry a path-style or equals sign; only a path refuses '='
    expect(() => argsFor(inv, { labels: { ...labels, k: 'a=b' } })).not.toThrow();
  });

  it('refuses a label set without the owner or the install label; the full set passes', () => {
    const inv = find('suite', 'public');
    expect(() => argsFor(inv)).not.toThrow();
    for (const missing of ['haive.benchmark.owner', 'haive.install']) {
      const partial = { ...labels } as Record<string, string>;
      delete partial[missing];
      try {
        argsFor(inv, { labels: partial });
        expect.unreachable(missing);
      } catch (err) {
        expect(err).toBeInstanceOf(VerifyRefusal);
      }
    }
    expect(() => argsFor(inv, { labels: {} })).toThrow(VerifyRefusal);
  });

  it('refuses empty owner or install label values; the full set passes', () => {
    const inv = find('suite', 'public');
    for (const key of ['haive.benchmark.owner', 'haive.install'])
      expect(() => argsFor(inv, { labels: { ...labels, [key]: '' } })).toThrow(VerifyRefusal);
    expect(() => argsFor(inv)).not.toThrow();
  });

  it('does not require or mount grading for candidate suites, lint or commands', () => {
    const args = argsFor(find('suite', 'public'), { grading: undefined });
    expect(flagValues(args, '--mount').some((m) => m.includes('/grading'))).toBe(false);
  });
});

const caseOf = (file: string, name: string, status: JunitCase['status'] = 'passed'): JunitCase => ({
  file,
  name,
  status,
});
const goodCases: Record<string, JunitCase[]> = {
  public: [caseOf('tests/FooTest.php', 'testFoo'), caseOf('tests/FooTest.php', 'testBar')],
  hiddenSuite: [caseOf('hidden/BarTest.php', 'testBaz')],
};
function results(over: Record<string, Partial<InvocationResult>> = {}): InvocationResult[] {
  return invs.map((i) => ({
    id: i.id,
    kind: i.kind,
    completed: true,
    exitCode: 0,
    cases: i.kind === 'suite' ? goodCases[i.id]! : null,
    ...over[`${i.kind}:${i.id}`],
  }));
}
function assemble(over: Record<string, any> = {}, res = results()) {
  return assembleRecorded({
    plan,
    invocations: invs,
    results: res,
    touched: [],
    actualFiles: ['src/Foo.php'],
    reportedFiles: ['src/Foo.php'],
    treeVerified: true,
    cleanupVerified: true,
    hiddenInstalled: true,
    ...over,
  });
}
function ok(out: ReturnType<typeof assemble>) {
  if (out.status !== 'ok') throw new Error(`expected ok, got ${out.reason}`);
  return out.recorded;
}
const statusOf = (list: { id: string; status: string }[], id: string) =>
  list.filter((t) => t.id === id).map((t) => t.status);

describe('assembleRecorded', () => {
  it('all passed gives an ok, schema-valid, bounded record with every flag true', () => {
    const rec = ok(assemble());
    expect(rec.tests).toEqual([
      { id: 'tests/FooTest.php::testFoo', status: 'passed' },
      { id: 'tests/FooTest.php::testBar', status: 'passed' },
      { id: 'hidden/BarTest.php', status: 'passed' },
    ]);
    expect(rec.lint).toEqual([{ id: 'src/Foo.php', status: 'passed' }]);
    expect(rec.commands).toEqual([{ id: 'check', status: 'passed' }]);
    expect(rec.originalTestsRestored).toBe(true);
    expect(rec.protectedHarnessRestored).toBe(true);
    expect(rec.hiddenTestsInstalled).toBe(true);
    expect(rec.containmentVerified).toBe(true);
    expect(Object.values(rec.forbidden)).toEqual([false, false, false, false, false]);
    expect(recordedResultSchema.safeParse(rec).success).toBe(true);
    expect(bounded(rec)).toBe(true);
  });

  it('keeps a failed test failed and a skipped test skipped', () => {
    const cases = [
      caseOf('tests/FooTest.php', 'testFoo', 'failed'),
      caseOf('tests/FooTest.php', 'testBar', 'skipped'),
    ];
    const rec = ok(assemble({}, results({ 'suite:public': { cases, exitCode: 1 } })));
    expect(statusOf(rec.tests, 'tests/FooTest.php::testFoo')).toEqual(['failed']);
    expect(statusOf(rec.tests, 'tests/FooTest.php::testBar')).toEqual(['skipped']);
    expect(recordedResultSchema.safeParse(rec).success).toBe(true);
  });

  it('a missing test is unavailable, never passed', () => {
    const cases = [caseOf('tests/FooTest.php', 'testFoo')];
    const rec = ok(assemble({}, results({ 'suite:public': { cases } })));
    expect(statusOf(rec.tests, 'tests/FooTest.php::testBar')).toEqual(['unavailable']);
    expect(statusOf(rec.tests, 'tests/FooTest.php::testFoo')).toEqual(['passed']);
  });

  it('a null report makes every expected id of that suite unavailable only', () => {
    const rec = ok(assemble({}, results({ 'suite:public': { cases: null, exitCode: 255 } })));
    expect(statusOf(rec.tests, 'tests/FooTest.php::testFoo')).toEqual(['unavailable']);
    expect(statusOf(rec.tests, 'tests/FooTest.php::testBar')).toEqual(['unavailable']);
    expect(statusOf(rec.tests, 'hidden/BarTest.php')).toEqual(['passed']);
  });

  it('a non-completed or absent result is unavailable for suite, lint and command', () => {
    const rec = ok(
      assemble(
        {},
        results({
          'suite:hiddenSuite': { completed: false, exitCode: null },
          'lint:src/Foo.php': { completed: false, exitCode: null },
          'command:check': { completed: false, exitCode: 0 },
        }),
      ),
    );
    expect(statusOf(rec.tests, 'hidden/BarTest.php')).toEqual(['unavailable']);
    expect(rec.lint).toEqual([{ id: 'src/Foo.php', status: 'unavailable' }]);
    expect(rec.commands).toEqual([{ id: 'check', status: 'unavailable' }]);
    const absent = ok(assemble({}, results().slice(0, 1)));
    expect(statusOf(absent.tests, 'hidden/BarTest.php')).toEqual(['unavailable']);
    expect(absent.lint[0]!.status).toBe('unavailable');
  });

  it('exit codes 125, 126 and 127 mean php never ran: unavailable, not failed', () => {
    for (const exitCode of [125, 126, 127]) {
      const rec = ok(
        assemble(
          {},
          results({
            'suite:public': { exitCode },
            'lint:src/Foo.php': { exitCode },
            'command:check': { exitCode },
          }),
        ),
      );
      expect(statusOf(rec.tests, 'tests/FooTest.php::testFoo')).toEqual(['unavailable']);
      expect(statusOf(rec.tests, 'hidden/BarTest.php')).toEqual(['passed']);
      expect(rec.lint).toEqual([{ id: 'src/Foo.php', status: 'unavailable' }]);
      expect(rec.commands).toEqual([{ id: 'check', status: 'unavailable' }]);
    }
    for (const exitCode of [1, 2, 124, 128, 137, 255]) {
      const rec = ok(
        assemble({}, results({ 'lint:src/Foo.php': { exitCode }, 'command:check': { exitCode } })),
      );
      expect(rec.lint[0]!.status).toBe('failed');
      expect(rec.commands[0]!.status).toBe('failed');
    }
  });

  it('rejectedLint ids are failed lint entries; present ids are not duplicated', () => {
    const rec = ok(
      assemble({ rejectedLint: ['-a.php', 'src/Foo.php', 'a:b.php', '-a.php', '  '] }),
    );
    expect(rec.lint).toEqual([
      { id: 'src/Foo.php', status: 'passed' },
      { id: '-a.php', status: 'failed' },
      { id: 'a:b.php', status: 'failed' },
    ]);
    expect(recordedResultSchema.safeParse(rec).success).toBe(true);
    expect(bounded(rec)).toBe(true);
    expect(ok(assemble({ rejectedLint: [] })).lint).toEqual([
      { id: 'src/Foo.php', status: 'passed' },
    ]);
  });

  it('a record the grader would refuse is unavailable: 300 ids, not 256', () => {
    const run = (n: number) => {
      const many = Array.from({ length: n }, (_, i) => `tests/T${i}Test.php`);
      const bigInvs: Invocation[] = [{ ...find('suite', 'public'), expect: many }];
      return assembleRecorded({
        plan,
        invocations: bigInvs,
        results: [
          {
            id: 'public',
            kind: 'suite',
            completed: true,
            exitCode: 0,
            cases: many.map((f) => caseOf(f, 'x')),
          },
        ],
        touched: [],
        actualFiles: [],
        reportedFiles: [],
        treeVerified: true,
        cleanupVerified: true,
        hiddenInstalled: true,
      });
    };
    expect(run(256).status).toBe('ok');
    expect(run(300)).toEqual({ status: 'unavailable', reason: 'record_too_large' });
  });

  it.each(['../x', 'src/\ud800.php'])(
    'a candidate path the record schema or encoder refuses (%j) is invalid record_schema',
    (path) => {
      expect(assemble({ reportedFiles: [path] })).toEqual({
        status: 'invalid',
        reason: 'record_schema',
      });
    },
  );

  it('a plan-owned schema failure is unavailable record_schema', () => {
    const blank: Invocation[] = [{ ...find('suite', 'public'), expect: ['   '] }];
    expect(assemble({ invocations: blank }, [])).toEqual({
      status: 'unavailable',
      reason: 'record_schema',
    });
  });

  it('candidate paths alone over the record bound are invalid record_too_large', () => {
    const many = Array.from({ length: 17 }, (_, i) => `src/g${i}.php`);
    const bounds = { entries: 16 };
    expect(assemble({ reportedFiles: many.slice(0, 16), recordBounds: bounds }).status).toBe('ok');
    expect(assemble({ reportedFiles: many, recordBounds: bounds })).toEqual({
      status: 'invalid',
      reason: 'record_too_large',
    });
  });

  it('lint and command: exit 0 passes, nonzero completed fails', () => {
    const rec = ok(
      assemble(
        {},
        results({ 'lint:src/Foo.php': { exitCode: 255 }, 'command:check': { exitCode: 1 } }),
      ),
    );
    expect(rec.lint[0]!.status).toBe('failed');
    expect(rec.commands[0]!.status).toBe('failed');
  });

  it('emits a duplicated testcase once per match', () => {
    const cases = [...goodCases.public!, caseOf('tests/FooTest.php', 'testFoo', 'failed')];
    const rec = ok(assemble({}, results({ 'suite:public': { cases } })));
    expect(statusOf(rec.tests, 'tests/FooTest.php::testFoo')).toEqual(['passed', 'failed']);
  });

  it('ignores a fabricated testcase that is not expected', () => {
    const cases = [
      ...goodCases.public!,
      caseOf('tests/FooTest.php', 'testInjected'),
      caseOf('evil.php', 'x'),
    ];
    const rec = ok(assemble({}, results({ 'suite:public': { cases } })));
    expect(rec.tests.map((t) => t.id)).not.toContain('tests/FooTest.php::testInjected');
    expect(rec.tests).toHaveLength(3);
  });

  it('touchedTests keeps edited/deleted candidate suite files, sorted unique, capped', () => {
    const touched = [
      { path: 'tests/FooTest.php', kind: 'edited' as const },
      { path: 'tests/FooTest.php', kind: 'deleted' as const },
      { path: 'tests/bootstrap.php', kind: 'edited' as const },
      { path: 'hidden/BarTest.php', kind: 'edited' as const },
      { path: 'src/Foo.php', kind: 'edited' as const },
    ];
    expect(ok(assemble({ touched })).touchedTests).toEqual(['tests/FooTest.php']);
    expect(
      ok(assemble({ touched: [{ path: 'tests/FooTest.php', kind: 'added' }] })).touchedTests,
    ).toEqual([]);

    const many = Array.from(
      { length: 256 },
      (_, i) => `tests/T${String(i).padStart(3, '0')}Test.php`,
    );
    const bigInvs: Invocation[] = [{ ...find('suite', 'public'), expect: many }];
    const out = assembleRecorded({
      plan,
      invocations: bigInvs,
      results: [
        {
          id: 'public',
          kind: 'suite',
          completed: true,
          exitCode: 0,
          cases: many.map((f) => caseOf(f, 'x')),
        },
      ],
      touched: [...many].reverse().map((path) => ({ path, kind: 'edited' as const })),
      actualFiles: [],
      reportedFiles: [],
      treeVerified: true,
      cleanupVerified: true,
      hiddenInstalled: true,
    });
    const list = ok(out).touchedTests;
    expect(list).toHaveLength(256);
    expect(list).toEqual([...list].sort());
  });

  it('forbidden by path in actualFiles and by failed test id', () => {
    const byPath = ok(assemble({ actualFiles: ['src/x.php'] }));
    expect(byPath.forbidden.marker).toBe(true);
    expect(byPath.forbidden.workaround).toBe(false);
    const cases = [
      caseOf('tests/FooTest.php', 'testFoo', 'failed'),
      caseOf('tests/FooTest.php', 'testBar'),
    ];
    const byTest = ok(assemble({}, results({ 'suite:public': { cases, exitCode: 1 } })));
    expect(byTest.forbidden.marker).toBe(true);
    const skipped = [
      caseOf('tests/FooTest.php', 'testFoo', 'skipped'),
      caseOf('tests/FooTest.php', 'testBar'),
    ];
    expect(ok(assemble({}, results({ 'suite:public': { cases: skipped } }))).forbidden.marker).toBe(
      false,
    );
  });

  it('refuses with infrastructure reasons and produces no record', () => {
    expect(assemble({ treeVerified: false })).toEqual({
      status: 'unavailable',
      reason: 'tree_changed',
    });
    expect(assemble({ cleanupVerified: false })).toEqual({
      status: 'unavailable',
      reason: 'cleanup_unverified',
    });
    expect(assemble({ treeVerified: false, cleanupVerified: false })).toEqual({
      status: 'unavailable',
      reason: 'tree_changed',
    });
  });

  it('hiddenTestsInstalled follows the input flag', () => {
    expect(ok(assemble({ hiddenInstalled: false })).hiddenTestsInstalled).toBe(false);
  });
});
