import { describe, it, expect } from 'vitest';
import { ALL_REVIEW_DIMENSION_IDS } from '@haive/shared/review';
import { activePersonaNonce } from '../../persona-seal.js';
import { preReportGate } from '../_pre-report-gate.js';
import {
  phase0b5SpecQualityStep,
  resolveReviewResult,
  parseCorrectorOutput,
  parseScopeQuestions,
  parseSpecQualityOutput,
  type SpecQualityApply,
} from './05-phase-0b5-spec-quality.js';
import type { StepContext, StepApplyArgs, StepLoopPassRecord } from '../../step-definition.js';

const ctx = { logger: { info: () => {} } } as unknown as StepContext;

describe('spec correction scope boundary', () => {
  const draft = '{"amendedSpec":"Draft change","scopeQuestions":["Draft?"]}\n';

  it('discards draft questions after an invalid final report', () => {
    expect(parseScopeQuestions(draft + '{"scopeQuestions":[42]}')).toEqual([]);
  });

  it('uses the final questions after a draft', () => {
    expect(parseScopeQuestions(draft + '{"scopeQuestions":[" Final? "]}')).toEqual(['Final?']);
  });

  it('keeps the questions when a supplementary block follows', () => {
    expect(parseScopeQuestions(draft + '{"accepted":["a"]}')).toEqual(['Draft?']);
  });

  describe.each(['bare', 'fenced'])('%s corrector reports', (format) => {
    const block = (json: string) =>
      format === 'bare' ? json : ['```json', json, '```'].join('\n');
    const amendedSpec = 'FULL SPEC';
    const scopeQuestions = ['Remove module X?'];
    const report = { amendedSpec, scopeQuestions };

    it.each([report, { amendedSpec }, { scopeQuestions }])(
      'prefers the correction over trailing dispositions (%#)',
      (correction) => {
        const raw =
          block(JSON.stringify(correction)) + '\n' + block('{"accepted":["a"],"rejected":[]}');
        expect(parseCorrectorOutput(raw)).toEqual({
          amendedSpec: null,
          scopeQuestions: [],
          ...correction,
        });
      },
    );

    it('holds the amendment when a trailing disposition pair is cut', () => {
      const raw = block(JSON.stringify(report)) + '\n' + block('{"accepted":["a"],"rejected":[');
      expect(parseCorrectorOutput(raw)).toEqual({
        amendedSpec: null,
        scopeQuestions,
        incomplete: true,
      });
    });

    it('applies the amendment when the tail ends before rejected', () => {
      const raw = block(JSON.stringify(report)) + '\n' + block('{"accepted":["a"');
      expect(parseCorrectorOutput(raw)).toEqual(report);
    });
  });

  it.each([
    '{"accepted":[],"rejected":[',
    '{"accepted":[],"rejected":false}',
    '{"amendedSpec":"Original with a cut',
    '{"amendedSpec":"Revised","scopeQuestions":[',
    '{"amendedSpec":"Draft"}\n{"amendedSpec":"Revised',
    draft + '{"amendedSpec":"Revised',
  ])(
    'keeps the previous spec and stops on a cut or unreadable correction (%#)',
    async (llmOutput) => {
      const out = await phase0b5SpecQualityStep.apply(ctx, {
        detected: { spec: 'Original' },
        iteration: 1,
        previousIterations: [],
        formValues: {},
        llmOutput,
      } as never);
      expect(out).toMatchObject({ spec: 'Original', incomplete: true });
      if (llmOutput.startsWith(draft)) expect(out.scopeQuestions).toEqual(['Draft?']);
      expect(
        await phase0b5SpecQualityStep.loop!.shouldContinue({
          ctx,
          applyOutput: out,
          iteration: 1,
          previousIterations: [],
        } as never),
      ).toBe(false);
    },
  );

  it('reads complete dispositions without an amendment and continues review', async () => {
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 1,
      previousIterations: [],
      formValues: {},
      llmOutput: '{"accepted":[],"rejected":[{"finding":"a","reason":"already covered"}]}',
    } as never);
    expect(out).toMatchObject({ spec: 'Original', source: 'correct' });
    expect(out.incomplete).toBeUndefined();
    expect(
      await phase0b5SpecQualityStep.loop!.shouldContinue({
        ctx,
        applyOutput: out,
        iteration: 1,
        previousIterations: [],
      } as never),
    ).toBe(true);
  });

  it('applies the final amendment when only the draft includes scopeQuestions', async () => {
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 1,
      previousIterations: [],
      formValues: {},
      llmOutput:
        '{"amendedSpec":"DRAFT","scopeQuestions":[]}\n{"amendedSpec":"FINAL","accepted":["a"],"rejected":[]}',
    } as never);
    expect(out).toMatchObject({ spec: 'FINAL', verdict: 'NEEDS_REVISION' });
    expect(out.scopeQuestions).toBeUndefined();
  });

  it.each([
    ['{"amendedSpec":"Final change","scopeQuestions":[]}', 'Final change'],
    ['{"scopeQuestions":[]}', 'Original'],
    ['{"amendedSpec":"Unsafe change","scopeQuestions":[42]}', 'Original'],
  ])('takes the amendment and questions from one report (%#)', async (final, spec) => {
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 1,
      previousIterations: [],
      formValues: {},
      llmOutput: draft + final,
    } as never);
    expect(out).toMatchObject({ spec, verdict: 'NEEDS_REVISION' });
    expect(out.scopeQuestions).toBeUndefined();
  });

  it('preserves the original draft and stops automatic correction for a conflicting decision', async () => {
    const questions = ['May Navigation be removed despite the preserve-permissions constraint?'];
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Install Admin Toolbar and preserve permissions.' },
      iteration: 1,
      previousIterations: [],
      formValues: {},
      llmOutput: {
        amendedSpec: 'Remove Navigation and its permissions, then install Admin Toolbar.',
        scopeQuestions: questions,
      },
    } as never);
    expect(out.spec).toBe('Install Admin Toolbar and preserve permissions.');
    expect(out.verdict).toBe('BLOCKING_AMBIGUITY');
    expect(out.scopeQuestions).toEqual(questions);
    expect(
      await phase0b5SpecQualityStep.loop!.shouldContinue({
        ctx,
        applyOutput: out,
        iteration: 1,
        previousIterations: [],
      } as never),
    ).toBe(false);
  });
});

function review(over: Partial<SpecQualityApply>): SpecQualityApply {
  return {
    verdict: 'NEEDS_REVISION',
    score: 5,
    findings: [],
    source: 'review',
    spec: 'SPEC',
    ...over,
  };
}

function pass(applyOutput: SpecQualityApply): StepLoopPassRecord {
  return { iteration: 0, llmOutput: '', applyOutput, continueRequested: true };
}

describe('resolveReviewResult (regression guard)', () => {
  it('keeps a lower-scored re-review that surfaces a NEW blocking finding (no spec rollback)', () => {
    // Reproduces the live it6 bug: re-review of the corrected spec scored 6 with a new
    // blocking finding, but the prior review scored 7. The guard must NOT revert to the
    // prior (older, shorter) spec — the blocking finding must drive another correction.
    const current = review({
      score: 6,
      findings: [{ dimension: 'acceptance_criteria', severity: 'high', comment: 'AC4 fails' }],
      spec: 'CORRECTED SPEC (longer)',
    });
    const best = review({ score: 7, findings: [], spec: 'OLD SHORTER SPEC' });
    const result = resolveReviewResult(current, best);
    expect(result).toBe(current);
    expect(result.spec).toBe('CORRECTED SPEC (longer)');
    expect(result.score).toBe(6);
    expect(result.findings[0]?.severity).toBe('high');
  });

  it('borrows the prior verdict/score on a pure non-blocking wobble but keeps the corrected spec', () => {
    const current = review({
      verdict: 'NEEDS_REVISION',
      score: 5,
      findings: [{ dimension: 'documentation_updates', severity: 'medium', comment: 'minor' }],
      spec: 'CORRECTED SPEC',
    });
    const best = review({ verdict: 'APPROVED', score: 8, findings: [], spec: 'OLD SPEC' });
    const result = resolveReviewResult(current, best);
    expect(result.verdict).toBe('APPROVED');
    expect(result.score).toBe(8);
    // spec + findings stay the CURRENT ones — only verdict/score are borrowed.
    expect(result.spec).toBe('CORRECTED SPEC');
    expect(result.findings[0]?.severity).toBe('medium');
  });

  it('returns the current review unchanged when it already ranks at least as high', () => {
    const current = review({ verdict: 'APPROVED', score: 9, spec: 'CURRENT' });
    const best = review({ verdict: 'NEEDS_REVISION', score: 7, spec: 'OLD' });
    expect(resolveReviewResult(current, best)).toBe(current);
  });

  it('never lets a BLOCKING_AMBIGUITY be overridden by a prior APPROVED', () => {
    const current = review({
      verdict: 'BLOCKING_AMBIGUITY',
      score: 3,
      findings: [],
      spec: 'CURRENT',
    });
    const best = review({ verdict: 'APPROVED', score: 9, spec: 'OLD' });
    const result = resolveReviewResult(current, best);
    expect(result).toBe(current);
    expect(result.verdict).toBe('BLOCKING_AMBIGUITY');
  });

  it('returns current when there is no prior review', () => {
    const current = review({ score: 4 });
    expect(resolveReviewResult(current, null)).toBe(current);
  });
});

describe('parseSpecQualityOutput', () => {
  const draft = '```json\n{"verdict":"APPROVED","score":10,"findings":[]}\n```';

  it.each(['```json\n{"require":{"example":"1"}}\n```', draft])(
    'uses the final review after quoted JSON or an approved draft (%#)',
    (first) => {
      const final = '```json\n{"verdict":"NEEDS_REVISION","score":4,"findings":[]}\n```';
      expect(parseSpecQualityOutput(`${first}\n${final}`)).toMatchObject({
        verdict: 'NEEDS_REVISION',
        score: 4,
      });
    },
  );

  it.each(['{"verdict":"NEEDS_REVISION","score":4}', '{"score":"bad","findings":[]}'])(
    'treats an invalid final review as unreadable despite an approved draft (%#)',
    async (final) => {
      const llmOutput = `${draft}\n${final}`;
      expect(parseSpecQualityOutput(llmOutput)).toBeNull();
      const out = await phase0b5SpecQualityStep.apply(ctx, {
        detected: { spec: 'Original' },
        iteration: 0,
        previousIterations: [],
        formValues: {},
        llmOutput,
      } as never);
      expect(out).toMatchObject({
        source: 'stub',
        verdict: 'NEEDS_REVISION',
        score: 5,
        findings: [],
        spec: 'Original',
      });
    },
  );

  it.each([
    ['', []],
    [
      '{"severity":"medium","comment":"missing limit"}',
      [expect.objectContaining({ comment: 'missing limit' })],
    ],
  ] as const)('stubs a cut approval and retains any findings (%#)', async (tail, findings) => {
    const start = '{"verdict":"APPROVED","score":9,"findings":[';
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 0,
      previousIterations: [],
      formValues: {},
      llmOutput: start + tail,
    } as never);
    expect(out).toMatchObject({ source: 'stub', verdict: 'NEEDS_REVISION', score: 5, findings });
    expect(parseSpecQualityOutput(start + '],}')?.verdict).toBe('APPROVED');
  });

  it.each([
    '',
    ',"score":3,"findings":[',
    ',"score":3,"findings":[{"severity":"high","comment":"which role?"}',
  ])('stops for a person on a cut BLOCKING_AMBIGUITY (%#)', async (tail) => {
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 0,
      previousIterations: [],
      formValues: {},
      llmOutput: '{"verdict":"BLOCKING_AMBIGUITY"' + tail,
    } as never);
    expect(out).toMatchObject({ source: 'review', verdict: 'BLOCKING_AMBIGUITY' });
    if (tail.includes('which role?'))
      expect(out.findings).toMatchObject([{ comment: 'which role?' }]);
    expect(
      await phase0b5SpecQualityStep.loop!.shouldContinue({
        applyOutput: out,
        iteration: 0,
      } as never),
    ).toBe(false);
  });

  it('keeps a cut revision request incomplete even after an earlier approval', async () => {
    const out = await phase0b5SpecQualityStep.apply(ctx, {
      detected: { spec: 'Original' },
      iteration: 2,
      previousIterations: [{ applyOutput: review({ verdict: 'APPROVED' }) }],
      formValues: {},
      llmOutput: '{"verdict":"NEEDS_REVISION","score":4,"findings":[',
    } as never);
    expect(out).toMatchObject({ source: 'review', verdict: 'NEEDS_REVISION', incomplete: true });
  });

  it('parses a valid JSON review', () => {
    const raw =
      '```json\n{"verdict":"NEEDS_REVISION","score":6,"findings":[{"dimension":"x","severity":"error","comment":"c"}]}\n```';
    const parsed = parseSpecQualityOutput(raw);
    expect(parsed?.verdict).toBe('NEEDS_REVISION');
    expect(parsed?.score).toBe(6);
    expect(parsed?.findings).toHaveLength(1);
  });

  it('returns null for a YAML review (the real stub trigger)', () => {
    // The live reviewer emitted YAML like this twice; it has no JSON object to parse.
    const yaml = [
      'severity: warn',
      'dimension: Stability',
      'required_revisions:',
      '  - fix it',
    ].join('\n');
    expect(parseSpecQualityOutput(yaml)).toBeNull();
  });
});

describe('apply review pass (stub on parse failure)', () => {
  it('yields source=stub with EMPTY findings so the corrector is not poisoned', async () => {
    const detected = {
      specSummary: '',
      spec: 'SPEC BODY',
      specLength: 9,
      currentBudget: 5,
      revising: false,
      reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
    };
    const args = {
      detected,
      formValues: {},
      llmOutput: 'not json at all\nseverity: warn',
      iteration: 0,
      previousIterations: [],
    } as unknown as StepApplyArgs<typeof detected>;
    const out = (await phase0b5SpecQualityStep.apply(ctx, args)) as SpecQualityApply;
    expect(out.source).toBe('stub');
    expect(out.findings).toHaveLength(0);
    expect(out.verdict).toBe('NEEDS_REVISION');
    expect(out.spec).toBe('SPEC BODY');
  });
});

describe('corrector prompt (review-to-corrector handoff)', () => {
  const detected = {
    specSummary: '',
    spec: 'ORIG SPEC',
    specLength: 9,
    currentBudget: 5,
    revising: false,
    reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
  };
  const buildIterationPrompt = phase0b5SpecQualityStep.loop!.buildIterationPrompt!;

  it('falls back to self-review when the preceding review was a lost stub', () => {
    const prompt = buildIterationPrompt({
      detected,
      formValues: { focusAreas: '' },
      iteration: 1, // odd = corrector
      previousIterations: [pass(review({ source: 'stub', findings: [], spec: 'S' }))],
    });
    expect(prompt).toContain('No usable reviewer findings this round');
    expect(prompt).not.toContain('=== Findings from iteration');
  });

  it.each(['review', 'stub'] as const)(
    'passes recovered findings from a %s to the corrector',
    (source) => {
      const prompt = buildIterationPrompt({
        detected,
        formValues: { focusAreas: '' },
        iteration: 1,
        previousIterations: [
          pass(
            review({
              source,
              score: 6,
              findings: [
                { dimension: 'acceptance_criteria', severity: 'high', comment: 'AC4 fails' },
              ],
              spec: 'S',
            }),
          ),
        ],
      });
      expect(prompt).toContain('=== Findings from iteration 1 ===');
      expect(prompt).toContain('[high] acceptance_criteria: AC4 fails');
      expect(prompt).not.toContain('No usable reviewer findings');
    },
  );
});

describe('REVIEW prompt hardening', () => {
  it('re-review prompt forbids YAML and demands a single JSON object', () => {
    const prompt = phase0b5SpecQualityStep.loop!.buildIterationPrompt!({
      detected: {
        specSummary: '',
        spec: 'SPEC',
        specLength: 4,
        currentBudget: 5,
        revising: false,
        reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
      },
      formValues: { focusAreas: '' },
      iteration: 2, // even = reviewer
      previousIterations: [],
    });
    expect(prompt).toContain('reply with a SINGLE JSON object');
    expect(prompt).toContain('YAML');
  });
});

describe('dimension scope on the review passes', () => {
  const HEADER = 'DIMENSION SCOPE FOR THIS RUN';
  const detected = (reviewDimensionIds: string[]) => ({
    specSummary: '',
    spec: 'SPEC',
    specLength: 4,
    currentBudget: 5,
    revising: false,
    reviewDimensionIds,
  });
  const narrowed = ALL_REVIEW_DIMENSION_IDS.filter((id) => id !== 'internationalization');
  const passes: [string, (ids: string[]) => string][] = [
    [
      'the first review',
      (ids) =>
        phase0b5SpecQualityStep.llm!.buildPrompt!({
          detected: detected(ids),
          formValues: {},
        } as never),
    ],
    [
      'a re-review',
      (ids) =>
        phase0b5SpecQualityStep.loop!.buildIterationPrompt!({
          detected: detected(ids),
          formValues: { focusAreas: '' },
          iteration: 2,
          previousIterations: [],
        }),
    ],
  ];

  it.each(passes)('binds %s to a narrowed dimension set', (_name, build) => {
    const prompt = build(narrowed);
    expect(narrowed.length).toBeLessThan(ALL_REVIEW_DIMENSION_IDS.length);
    expect(prompt.split(HEADER)).toHaveLength(2);
    expect(prompt).toContain('Do NOT raise findings under: Internationalization.');
    const end = prompt.indexOf(`[[HAIVE_AGENT_DEFINITION_END#${activePersonaNonce()}]]`);
    expect(prompt.indexOf(HEADER)).toBeGreaterThan(end);
  });

  it.each(passes)('adds no scope block to %s when nothing is excluded', (_name, build) => {
    expect(build([...ALL_REVIEW_DIMENSION_IDS])).not.toContain(HEADER);
  });
});

describe('05 form auto-submit on a spec revise', () => {
  const base = {
    specSummary: '',
    spec: 'SPEC',
    specLength: 4,
    currentBudget: 5,
    revising: false,
    reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
  };

  it('auto-submits when revising, carrying the durable budget default', () => {
    const schema = phase0b5SpecQualityStep.form!(ctx, { ...base, revising: true })!;
    expect(schema.autoSubmit).toBe(true);
    const budget = schema.fields.find((f) => f.id === 'maxIterations') as { default?: string };
    expect(budget.default).toBe('5');
  });

  it('gates on the first pass (no outstanding spec rejection)', () => {
    const schema = phase0b5SpecQualityStep.form!(ctx, { ...base, revising: false })!;
    expect(schema.autoSubmit).toBeUndefined();
  });
});

describe('pre-report gate: 05', () => {
  const GATE = preReportGate({
    citation: 'Cite the spec section, or the file and line you read.',
    severity:
      'Defend the chosen severity against the severity rules above: "high" is what keeps the review/correct loop iterating, so reserve it for a gap that would make the implementer build the wrong thing, miss a requirement or get stuck; otherwise "medium".',
    outOfScope:
      'Your own ideas for work the original user request did not ask for are not findings: leave them out, since this reply has no other place for them.',
  });
  const detected = {
    specSummary: '',
    spec: 'SPEC',
    specLength: 4,
    currentBudget: 5,
    revising: false,
    reviewDimensionIds: [...ALL_REVIEW_DIMENSION_IDS],
  };
  const iterate = (iteration: number) =>
    phase0b5SpecQualityStep.loop!.buildIterationPrompt!({
      detected,
      formValues: { focusAreas: '' },
      iteration,
      previousIterations: [],
    });

  it.each([
    [
      'first review',
      () => phase0b5SpecQualityStep.llm!.buildPrompt!({ detected, formValues: {} } as never),
    ],
    ['re-review', () => iterate(2)],
  ])('gates the %s once, after the persona', (_name, build) => {
    const prompt = build();
    const end = prompt.indexOf(`[[HAIVE_AGENT_DEFINITION_END#${activePersonaNonce()}]]`);
    expect(prompt.split(GATE)).toHaveLength(2);
    expect(end).toBeGreaterThan(0);
    expect(prompt.indexOf(GATE)).toBeGreaterThan(end);
  });

  it('does not turn the corrector into a finding producer', () => {
    expect(iterate(1)).not.toContain('PRE-REPORT GATE');
  });
});
