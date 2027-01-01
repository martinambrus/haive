import { describe, it, expect } from 'vitest';
import { hasAnyKey, parseAgentJson, parseReviewJson, selectAgentReport } from './_agent-json.js';
import {
  parseCorrectorOutput,
  parseScopeQuestions,
  parseSpecQualityOutput,
} from './05-phase-0b5-spec-quality.js';
import { parsePeerReview, parseReviewLens, parseSecurityReview } from './08c-code-review.js';
import { parseAdversaryOutput } from './08d-adversarial-qa.js';
import { specAuditStep } from './04a-spec-audit.js';
import { parseCodeAuditFindings } from './08c2-code-audit.js';
import { parseSimplifierOutput, parseFixupOutput } from './07a-code-simplify.js';
import {
  parseValidatorOutput,
  parseFixerOutput as parseValidateFixerOutput,
} from './07b-phase-4-validate.js';
import { parseBrowserTestOutput } from './08a-browser-verify.js';
import { parseTesterOutput } from './08b-test-management.js';

/** The JSON an agent quotes as evidence before emitting its own report. Anchoring on the
 *  first ```json fence parsed THIS as the report, and because every schema field
 *  defaults, it validated as a clean, empty, successful result. */
const EVIDENCE = '```json\n{"require":{"drupal/core":"^10"},"debug":true}\n```';

/** Evidence fence, then the agent's real answer. */
function quoted(report: string): string {
  return `Evidence:\n${EVIDENCE}\nMy report:\n\`\`\`json\n${report}\n\`\`\``;
}

describe('hasAnyKey', () => {
  it('accepts an object naming any listed key', () => {
    expect(hasAnyKey({ verdict: 'APPROVE' }, ['verdict', 'findings'])).toBe(true);
    expect(hasAnyKey({ findings: [] }, ['verdict', 'findings'])).toBe(true);
  });

  it('rejects an object naming none of them, and every non-object', () => {
    expect(hasAnyKey({ require: {} }, ['verdict', 'findings'])).toBe(false);
    expect(hasAnyKey({}, ['verdict', 'findings'])).toBe(false);
    expect(hasAnyKey([{ verdict: 'APPROVE' }], ['verdict'])).toBe(false);
    expect(hasAnyKey(null, ['verdict'])).toBe(false);
    expect(hasAnyKey('verdict', ['verdict'])).toBe(false);
  });
});

describe('parseAgentJson', () => {
  const accept = (c: unknown) => (hasAnyKey(c, ['ok']) ? (c as { ok: unknown }) : null);

  it('passes an already-parsed object straight to accept', () => {
    expect(parseAgentJson({ ok: 1 }, accept)).toEqual({ ok: 1 });
    expect(parseAgentJson({ nope: 1 }, accept)).toBeNull();
  });

  it('returns null for empty, non-string, non-object raw', () => {
    expect(parseAgentJson(null, accept)).toBeNull();
    expect(parseAgentJson('', accept)).toBeNull();
    expect(parseAgentJson(42, accept)).toBeNull();
  });

  it('skips a quoted candidate and takes the agent’s own', () => {
    expect(parseAgentJson(quoted('{"ok":true}'), accept)).toEqual({ ok: true });
  });
});

describe('parseReviewJson', () => {
  it('applies the verdict/findings gate', () => {
    const id = (c: unknown) => c as Record<string, unknown>;
    expect(parseReviewJson({ verdict: 'APPROVE' }, id)).toEqual({ verdict: 'APPROVE' });
    expect(parseReviewJson({ require: {} }, id)).toBeNull();
  });
});

// One case per parser that used to read the quoted evidence as the agent's answer.
// Each assertion is the finding, fix, failure or test that would otherwise vanish.
describe('an agent’s quoted JSON never stands in for its report', () => {
  const audit = (llmOutput: string) => specAuditStep.apply({} as never, { llmOutput } as never);

  it('04a spec audit reports the gap, not a clean spec', async () => {
    const raw = quoted(
      '{"findings":[{"dimension":"gap","severity":"high","comment":"no rollback"}]}',
    );
    await expect(audit(raw)).resolves.toEqual({
      findings: [{ dimension: 'gap', severity: 'high', comment: 'no rollback' }],
    });
  });

  it('08c2 code audit reports the defect, not clean code', () => {
    const f = parseCodeAuditFindings(
      quoted('{"findings":[{"severity":"critical","path":"a.ts","issue":"npe"}]}'),
    );
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('critical');
  });

  it('07a simplifier reports its changes, not "nothing to simplify"', () => {
    const s = parseSimplifierOutput(
      quoted('{"files_simplified":["a.ts"],"changes_made":["dedup"]}'),
    );
    expect(s!.filesSimplified).toEqual(['a.ts']);
    expect(s!.noChangesNeeded).toBe(false);
  });

  it('07a fixup reports the restore, not "no fixes"', () => {
    const f = parseFixupOutput(quoted('{"fixes_needed":true,"fixes_made":["restored guard"]}'));
    expect(f.fixesNeeded).toBe(true);
  });

  it('07b validator reports ISSUES_FOUND, not UNPARSEABLE', () => {
    const v = parseValidatorOutput(
      quoted(
        '{"verdict":"ISSUES_FOUND","issues":[{"severity":"high","description":"stale caller"}]}',
      ),
    );
    expect(v!.verdict).toBe('ISSUES_FOUND');
    expect(v!.issues).toHaveLength(1);
  });

  it('07b fixer reports its fixes, not "no fixes recorded"', () => {
    expect(parseValidateFixerOutput(quoted('{"fixes_made":["x"],"notes":"n"}')).fixesMade).toEqual([
      'x',
    ]);
  });

  it('08a browser tester reports the failure, not a pass', () => {
    const t = parseBrowserTestOutput(
      quoted('{"passed":false,"failures":[{"description":"500 on save"}]}'),
    );
    expect(t!.passed).toBe(false);
    expect(t!.failures).toHaveLength(1);
  });

  it('08b tester reports the tests it wrote, not "no tests"', () => {
    const t = parseTesterOutput(quoted('{"tests_created":["a.spec.ts"],"notes":"n"}'));
    expect(t.testsCreated).toEqual(['a.spec.ts']);
  });

  it('08b tester now salvages a repairable report (it had no jsonrepair pass before)', () => {
    expect(
      parseTesterOutput('```json\n{"tests_created":["a.spec.ts"],}\n```').testsCreated,
    ).toEqual(['a.spec.ts']);
  });

  it('a quoted object alone yields each parser’s empty/failed result', async () => {
    await expect(audit(EVIDENCE)).resolves.toEqual({ incomplete: true, findings: [] });
    expect(parseCodeAuditFindings(EVIDENCE)).toEqual([]);
    expect(parseSimplifierOutput(EVIDENCE)).toBeNull();
    expect(parseValidatorOutput(EVIDENCE)).toBeNull();
    expect(parseBrowserTestOutput(EVIDENCE)).toBeNull();
    expect(parseTesterOutput(EVIDENCE).testsCreated).toEqual([]);
  });
});

describe('final workflow reports', () => {
  const draft = '{"verdict":"APPROVE","findings":[]}';
  const cut = '{"verdict":"REQUEST_CHANGES","findings":[{"path":"a.ts","issue":"x"';
  const review = (text: string) => parseReviewJson(text, (value) => value);

  const final = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"lost update"}]}';
  it.each([
    '```\n' + final + '\n```',
    '```jsonc\n' + final + '\n```',
    '```json5\n' + final + '\n```',
    '`' + final + '`',
    '```json ' + final + '```',
    '    ```json\n    ' + final + '\n    ```',
    '```json' + final + '\n```',
    '```{.json}\n' + final + '\n```',
    '```\n```json\n' + final + '\n```',
    'See `example. Final report ' + final + ' ends here`.',
  ])('reads the final review alone and after an approval draft (%#)', (answer) => {
    expect.soft(review(draft + '\n' + answer)).toEqual(JSON.parse(final));
    expect(review(answer)).toEqual(JSON.parse(final));
  });

  it('reads the final review after a draft fence opened mid-line', () => {
    const text = ['My first pass: ```json', draft, '```', '```json', final, '```'].join('\n');
    expect(review(text)).toEqual(JSON.parse(final));
  });

  it('never applies a JSON draft when the final correction is cut inside a plain fence', () => {
    const text = [
      '```json',
      '{"amendedSpec":"Draft"}',
      '```',
      '```',
      '{"amendedSpec":"Final","scopeQuestions":["Proceed?",',
    ].join('\n');
    expect(parseCorrectorOutput(text)).toMatchObject({ amendedSpec: null, incomplete: true });
  });

  it('rejects a cut final review while preserving the default used by replay', () => {
    const text = [draft, cut].join('\n');
    expect(parseAgentJson(text, (value) => value)).toEqual(JSON.parse(draft));
    expect(review(text)).toBeNull();
  });

  it.each([
    ['08c security', parseSecurityReview, 'VULNERABLE', 'SECURE'],
    ['08c peer', parsePeerReview, 'REQUEST_CHANGES', 'APPROVE'],
    ['08c lens', parseReviewLens, 'REQUEST_CHANGES', 'APPROVE'],
    ['08d adversary', parseAdversaryOutput, 'FAIL', 'PASS'],
  ] as const)('%s rejects a cut approval after a blocking draft', (_, parse, verdict, approval) => {
    const blocking = JSON.stringify({
      verdict,
      findings: [{ severity: 'critical', issue: 'sqli' }],
    });
    expect(parse(blocking)).not.toBeNull();
    expect(parse(`${blocking}\n{"verdict":"${approval}","findings":[`)).toBeNull();
  });

  it.each([
    ['peer', parsePeerReview, 'APPROVE', 'DISCUSS'],
    ['security', parseSecurityReview, 'SECURE', 'NEEDS_FIXES'],
    ['lens', parseReviewLens, 'APPROVE', 'DISCUSS'],
  ] as const)(
    'keeps the first %s finding when the second cuts off',
    (_, parse, approval, verdict) => {
      const raw = `{"verdict":"${approval}","findings":[{"issue":"lost update"},{"severity":"high"`;
      expect(parse(raw)).toMatchObject({
        incomplete: true,
        verdict,
        findings: [{ issue: 'lost update' }],
      });
    },
  );

  it.each([
    ['peer', parsePeerReview, 'REQUEST_CHANGES'],
    ['security', parseSecurityReview, 'VULNERABLE'],
    ['lens', parseReviewLens, 'REQUEST_CHANGES'],
  ] as const)('keeps every valid %s finding in a mixed cut list', (_, parse, verdict) => {
    const raw = `{"verdict":"${verdict}","findings":[{"issue":"one"},null,{"issue":"two"},{"path":"a"`;
    expect(parse(raw)).toMatchObject({
      incomplete: true,
      verdict,
      findings: [{ issue: 'one' }, { issue: 'two' }],
    });
    expect(parse(raw + '}]}')).toBeNull();
  });

  it('keeps cut adversary findings on either side of an invalid entry', () => {
    const raw = '{"verdict":"FAIL","findings":[{"impact":"one"},null,{"impact":"two"},{"poc":';
    expect(parseAdversaryOutput(raw)).toMatchObject([{ impact: 'one' }, { impact: 'two' }]);
    expect(parseAdversaryOutput(raw + 'null}]}')).toBeNull();
  });

  it.each(['BLOCKING_AMBIGUITY', 'NEEDS_REVISION'])(
    'retains a cut %s with an unfinished finding',
    (verdict) => {
      const raw = `{"verdict":"${verdict}","findings":[{"comment":"scope gap"},{"severity":"high"`;
      expect(parseSpecQualityOutput(raw)).toMatchObject({
        verdict,
        incomplete: true,
        findings: expect.arrayContaining([expect.objectContaining({ comment: 'scope gap' })]),
      });
    },
  );

  it('05 rejects a cut approval after a high gap', () => {
    const blocking =
      '{"verdict":"NEEDS_REVISION","score":4,"findings":[{"severity":"high","comment":"gap"}]}';
    expect(
      parseSpecQualityOutput(`${blocking}\n{"verdict":"APPROVED","score":9,"findings":[`),
    ).toBeNull();
  });

  it('05 and 05a keep the scope question before a cut correction', () => {
    const text = '{"scopeQuestions":["Which?"]}\n{"amendedSpec":"partial';
    expect(parseCorrectorOutput(text)).toEqual({
      amendedSpec: null,
      scopeQuestions: ['Which?'],
      incomplete: true,
    });
    expect(parseScopeQuestions(text)).toEqual(['Which?']);
  });

  it.each([
    ['07b', parseValidatorOutput, '{"verdict":"VALID","issues":['],
    ['08a', parseBrowserTestOutput, '{"passed":true,"failures":['],
  ] as const)('%s rejects a cut pass alone but accepts a balanced repair', (_, parse, start) => {
    expect(parse(start)).toBeNull();
    expect(parse(start + ']}')).not.toBeNull();
    expect(parse(start + '],}')).toEqual(parse(start + ']}'));
  });

  it('07b rejects a cut VALID after reported issues', () => {
    const blocking =
      '{"verdict":"ISSUES_FOUND","issues":[{"severity":"high","description":"stale caller"}]}';
    expect(parseValidatorOutput(`${blocking}\n{"verdict":"VALID","issues":[`)).toBeNull();
  });

  it('08a rejects a pass when only escaping the inch mark closes the report', () => {
    expect(
      parseBrowserTestOutput('{"passed":true,"failures":[],"notes":"the 12" banner renders"}'),
    ).toBeNull();
  });

  it('08a rejects a cut pass after a failure', () => {
    expect(parseBrowserTestOutput('{"passed":false}\n{"passed":true,')).toBeNull();
  });

  it('treats cut evidence with a report key as unreadable', () => {
    // Fail closed because evidence with this key is indistinguishable from a cut report.
    const final = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"sqli"}]}';
    expect(review(`${final}\nEvidence: {"findings":[`)).toBeNull();
    expect(review(`${final}\nEvidence: {"notes":[`)).toEqual(JSON.parse(final));
  });

  it('keeps the final review through complete and cut supplementary blocks', () => {
    const final = '{"verdict":"REQUEST_CHANGES"}';
    expect(review([draft, final, '{"notes":[]}', '{"details":"cut'].join('\n'))).toEqual({
      verdict: 'REQUEST_CHANGES',
    });
  });

  it('08b keeps the tests named before a cut test list', () => {
    const parsed = parseTesterOutput('{"tests_created":["a.spec.ts"]}\n{"tests_created":[');
    expect(parsed.testsCreated).toEqual(['a.spec.ts']);
    expect(parsed.incomplete).toBe(true);
  });

  it('07a cannot verify a cut fixup after a draft', () => {
    expect(parseFixupOutput('{"fixes_needed":true}\n{"fixes_needed":false,').incomplete).toBe(true);
  });

  it('a quoted config can hide a cut review without a draft (known limit)', () => {
    const text = [EVIDENCE, '```json', cut].join('\n');
    expect(review(text)).toBeNull();
  });

  it.each([
    'The handler returns `{ findings: [] }` when empty.',
    "```ts\nreturn { verdict: 'APPROVE', findings: [] };\n```",
    "```ts\nexpect(out).toEqual({ verdict: 'APPROVE' });\n```",
    '```ts\nreturn { findings: rows, total: rows.length };\n```',
    "The fixture holds `{'verdict': 'APPROVE'}`.",
  ])('keeps the blocking review before quoted code %s', (code) => {
    const final = '{"verdict":"REQUEST_CHANGES","findings":[{"issue":"sqli"}]}';
    expect(review([final, code].join('\n'))).toEqual(JSON.parse(final));
  });

  it('ignores a refutation example after the actual decision', () => {
    const text = '{"refuted":false}\nThe fixture holds `{ refuted: true, evidence: "a.ts:12" }`.';
    expect(selectAgentReport(text, ['refuted'])).toEqual({ refuted: false });
  });

  it('reads past apostrophes in quoted code before a complete review', () => {
    const final = '{"verdict":"REQUEST_CHANGES"}';
    expect(review([draft, `{"a": 1 /* don't */}`, final].join('\n'))).toEqual(JSON.parse(final));
  });
});
