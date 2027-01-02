import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildVerificationStamp,
  type CheckSource,
  type VerificationInputs,
} from '../src/step-engine/steps/workflow/_commit-verification.js';
import {
  appendVerificationTrailer,
  formatVerificationTrailer,
  parseVerificationStamp,
  type VerificationCheck,
  type VerificationResult,
  type VerificationStamp,
} from '../src/step-engine/verification-trailer.js';

const source = (stepId: string, output: object, extra: Partial<CheckSource> = {}): CheckSource => ({
  stepId,
  round: 0,
  status: 'done',
  output: output as Record<string, unknown>,
  ...extra,
});
const qa = (output: object = {}, extra: Partial<CheckSource> = {}) =>
  source('08d-adversarial-qa', { ran: true, ...output }, extra);
const browser = (output: object = {}) =>
  source('08a-browser-verify', {
    ran: true,
    method: 'mcp',
    passed: true,
    failures: [],
    ...output,
  });
const build = (input: Partial<VerificationInputs>) =>
  buildVerificationStamp({
    round: 0,
    build: null,
    verify: null,
    testManagement: null,
    validation: null,
    browser: null,
    review: null,
    qa: null,
    gate2: null,
    freshness: [],
    ...input,
  });
const approve = source('09-gate-2-verify-approval', { decision: 'approve' });
const tree = (state: 'fresh' | 'stale') => ({
  stepId: '08d-adversarial-qa',
  state,
  round: 0,
  since: 'check' as const,
  laterWriters: [],
});

const validation = (changedFilesCoverage: object) =>
  source('07b-phase-4-validate', { verdict: 'VALID', changedFilesCoverage });

const rows: [string, Partial<VerificationInputs>, VerificationCheck, VerificationResult][] = [
  [
    'test management that passed after an unreadable tester report',
    {
      testManagement: source('08b-test-management', {
        action: 'create',
        testsPassed: true,
        incomplete: true,
      }),
    },
    'test_management',
    'not_run',
  ],
  [
    'test management that failed after an unreadable tester report',
    {
      testManagement: source('08b-test-management', {
        action: 'create',
        testsPassed: false,
        incomplete: true,
      }),
    },
    'test_management',
    'failed',
  ],
  [
    'test management that passed',
    { testManagement: source('08b-test-management', { action: 'create', testsPassed: true }) },
    'test_management',
    'passed',
  ],
  ['no row', {}, 'qa', 'none'],
  [
    'validation with reported issues even when coverage is incomplete',
    {
      validation: source('07b-phase-4-validate', {
        verdict: 'ISSUES_FOUND',
        exhaustedBudget: true,
      }),
    },
    'validation',
    'failed',
  ],
  [
    'validation over the whole change',
    { validation: validation({ listed: 3, total: 3 }) },
    'validation',
    'passed',
  ],
  [
    'validation over a capped list',
    { validation: validation({ listed: 2, total: 3 }) },
    'validation',
    'not_run',
  ],
  [
    'validation whose scan failed',
    { validation: validation({ listed: 3, total: 3, scanFailed: true }) },
    'validation',
    'not_run',
  ],
  [
    'validation with a total only',
    { validation: validation({ total: 3 }) },
    'validation',
    'passed',
  ],
  ['passed', { qa: qa() }, 'qa', 'passed'],
  [
    'runtime launch unverified',
    {
      verify: source('08-phase-5-verify', {
        runtimeSmoke: { ran: true, passed: null, httpStatus: null },
      }),
    },
    'smoke',
    'not_run',
  ],

  ['browser pass', { browser: browser() }, 'browser', 'passed'],
  [
    'browser pass listing a failure',
    { browser: browser({ failures: [{ description: 'bad' }] }) },
    'browser',
    'not_run',
  ],
  [
    'browser pass over an unstyled page',
    { browser: browser({ visualVerdict: 'UNSTYLED' }) },
    'browser',
    'not_run',
  ],
  ['failed', { qa: qa({ blocking: true }) }, 'qa', 'failed'],
  ['NOT RUN', { qa: qa({}, { status: 'skipped' }) }, 'qa', 'not_run'],
  [
    'TURNED OFF',
    {
      verify: source('08-phase-5-verify', {
        offSlots: ['lint'],
        test: { ran: true, passed: true },
        lint: { ran: false, passed: true },
      }),
    },
    'lint',
    'not_run',
  ],
  [
    'unticked but detected',
    {
      verify: source(
        '08-phase-5-verify',
        { test: { ran: true, passed: true }, lint: { ran: false, passed: false } },
        { detect: { lint: { command: 'eslint' } } },
      ),
    },
    'lint',
    'not_run',
  ],
  [
    'never detected',
    {
      verify: source(
        '08-phase-5-verify',
        { test: { ran: true, passed: true }, lint: { ran: false, passed: false } },
        { detect: { lint: null } },
      ),
    },
    'lint',
    'none',
  ],
  ['PARTIAL', { qa: qa({ coverage: { listed: 1, total: 3, truncated: true } }) }, 'qa', 'not_run'],
  ['INCOMPLETE', { qa: qa({ qaIncomplete: true }) }, 'qa', 'not_run'],
  ['stale', { qa: qa(), freshness: [tree('stale')] }, 'qa', 'stale'],
  ['approved', { qa: qa({ blocking: true }), gate2: approve }, 'qa', 'accepted_risk'],
];

describe('buildVerificationStamp', () => {
  it.each(rows)('%s', (_name, input, check, expected) => {
    const stamp = build(input);
    expect(stamp.checks[check]).toBe(expected);
    expect(parseVerificationStamp(stamp)).toEqual(stamp);
  });

  it.each([true, false])('stamps only flaky passes as partial evidence (passed=%s)', (passed) => {
    const testReruns = [{ classification: 'flaky' }];
    const stamp = build({
      verify: source('08-phase-5-verify', {
        test: { ran: true, passed: true },
        lint: { ran: true, passed: true },
        testReruns,
      }),
      testManagement: source('08b-test-management', {
        action: 'manage',
        testsPassed: passed,
        testReruns: passed ? testReruns : [...testReruns, { classification: 'failed' }],
      }),
    });
    expect(stamp.checks).toMatchObject({
      tests: 'not_run',
      lint: 'passed',
      test_management: passed ? 'not_run' : 'failed',
    });
  });

  it('refuses a stored value of another shape', () => {
    const stamp = build({});
    for (const value of [
      null,
      { ...stamp, version: 2 },
      { ...stamp, checks: { ...stamp.checks, qa: 'green' } },
      { ...stamp, checks: {} },
    ])
      expect(parseVerificationStamp(value)).toBeNull();
  });
});

const dir = mkdtempSync(path.join(tmpdir(), 'trailer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
/** What git itself reads as trailers after its whitespace cleanup. */
const parsed = (message: string) => {
  const file = path.join(dir, 'message');
  writeFileSync(file, execFileSync('git', ['stripspace'], { input: message }));
  return execFileSync('git', ['interpret-trailers', '--parse', file], { cwd: dir })
    .toString()
    .split('\n')
    .filter(Boolean);
};
const stamp: VerificationStamp = build({ qa: qa() });
const TRAILER = 'Haive-Verification: qa=passed';

describe('the verification trailer', () => {
  it('writes values with dashes, and none when nothing ran', () => {
    expect(formatVerificationTrailer(build({}))).toBe('Haive-Verification: none');
    expect(formatVerificationTrailer(build({ qa: qa({ ran: false }) }))).toBe(
      'Haive-Verification: qa=not-run',
    );
  });

  it.each([
    ['a subject alone', 'feat: x', []],
    ['a body', 'feat: x\n\nbody text', []],
    ['a trailer block', 'feat: x\n\nCo-Authored-By: A <a@b>', ['Co-Authored-By: A <a@b>']],
    ['whitespace-only separators', 'feat: x\n  \nReviewed-by: A  ', ['Reviewed-by: A']],
    [
      'a sign-off among prose',
      'feat: x\n\nprose\nSigned-off-by: A <a@b>',
      ['Signed-off-by: A <a@b>'],
    ],
    ['a cherry-pick line', 'feat: x\n\n(cherry picked from commit abc)', []],
    ['a trailing comment', 'feat: x\n\nAcked-by: A\n\n# note', ['Acked-by: A']],
  ])('is a real trailer after %s', (_name, message, others) => {
    const out = appendVerificationTrailer(message, stamp);
    expect(parsed(out)).toEqual([...others, TRAILER]);
  });

  it('drops the folded lines of an earlier line with it', () => {
    const message = 's\n\nTask: 1\nHaive-Verification: old\n  more';
    expect(parsed(appendVerificationTrailer(message, stamp))).toEqual(['Task: 1', TRAILER]);
  });

  // Git 2.43 reads `https://` as a trailer named https, 2.56 as text. A paragraph of its own is
  // read by both.
  it.each(['https://x.y/z', 'Task: 1\nhttps://x.y/z', 'https://x.y/z\nHaive-Verification: old'])(
    'stays readable below a line that starts with a URL: %j',
    (tail) => {
      const out = appendVerificationTrailer(`s\n\n${tail}`, stamp);
      expect(out.endsWith(`https://x.y/z\n\n${TRAILER}`)).toBe(true);
      expect(parsed(out)).toEqual([TRAILER]);
    },
  );

  it('replaces every earlier line below the subject', () => {
    const out = appendVerificationTrailer(
      'haive-verification: subject\n\nHAIVE-VERIFICATION: x\n\nbody\nHaive-Verification : y',
      stamp,
    );
    expect(out).toBe(`haive-verification: subject\n\nbody\n\n${TRAILER}`);
    expect(appendVerificationTrailer(out, null)).toBe('haive-verification: subject\n\nbody');
  });
});

describe('accepted gate signals in the stamp', () => {
  const acceptedBlocks = [{ signal: 'staleCheck', reason: 'private rationale 91ab' }];
  const gate = (output: object, extra: Partial<CheckSource> = {}) =>
    source('09-gate-2-verify-approval', { decision: 'approve', acceptedBlocks, ...output }, extra);
  const blocksOf = (stamp: VerificationStamp) =>
    (stamp as VerificationStamp & { acceptedBlocks?: unknown }).acceptedBlocks;

  it('copies them from an approved gate 2 of the same round', () => {
    const stamp = build({ qa: qa(), gate2: gate({}) });
    expect(blocksOf(stamp)).toEqual(acceptedBlocks);
    expect(parseVerificationStamp(stamp)).toEqual(stamp);
  });

  it.each<[string, CheckSource]>([
    ['rejected', gate({ decision: 'reject' })],
    ['not done', gate({}, { status: 'waiting_form' })],
    ['from another round', gate({}, { round: 1 })],
  ])('copies nothing from a gate 2 that is %s', (_name, gate2) => {
    expect(blocksOf(build({ qa: qa(), gate2 }))).toBeUndefined();
  });

  it('never writes the reason or the signal into the trailer', () => {
    const stamp = build({ qa: qa(), gate2: gate({}) });
    for (const text of [
      JSON.stringify(formatVerificationTrailer(stamp)),
      appendVerificationTrailer('feat: x', stamp),
    ]) {
      expect(text).not.toContain('private rationale 91ab');
      expect(text).not.toContain('staleCheck');
    }
  });
});
