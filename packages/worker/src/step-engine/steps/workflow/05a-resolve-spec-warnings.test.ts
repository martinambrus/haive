import { describe, it, expect } from 'vitest';
import { resolveSpecWarningsStep } from './05a-resolve-spec-warnings.js';
import type { StepContext } from '../../step-definition.js';

const ctx = {} as unknown as StepContext;
const base = {
  findings: ['[MEDIUM] documentation: minor'],
  blockingCount: 0,
  advisoryCount: 1,
  spec: 'SPEC',
  specFilePath: '/workspace/.haive/spec-review.md',
  hasAuditFindings: false,
};

describe('05a form auto-submit on a spec revise', () => {
  it.each([
    ['{"amendedSpec":"LONGER', []],
    ['{"amendedSpec":"LONGER","scopeQuestions":["Proceed?",', ['Proceed?']],
  ] as const)(
    'keeps the input spec and any recovered question on a cut correction (%#)',
    async (llmOutput, questions) => {
      const out = await resolveSpecWarningsStep.apply(
        { logger: { info: () => undefined, warn: () => undefined } } as never,
        {
          detected: { ...base, revising: false },
          formValues: { action: 'agent' },
          iteration: 0,
          previousIterations: [],
          llmOutput,
        },
      );
      expect(out).toMatchObject({ spec: base.spec, incomplete: true });
      expect(out.scopeQuestions ?? []).toEqual(questions);
    },
  );

  it('reads complete dispositions without an amendment', async () => {
    const out = await resolveSpecWarningsStep.apply(
      { logger: { info: () => undefined } } as never,
      {
        detected: { ...base, revising: false },
        formValues: { action: 'agent' },
        iteration: 0,
        previousIterations: [],
        llmOutput: { accepted: [], rejected: [] },
      },
    );
    expect(out.spec).toBe(base.spec);
    expect(out.incomplete).toBeUndefined();
  });

  it('does not apply an earlier amendment when the final report only answers scope questions', async () => {
    const out = await resolveSpecWarningsStep.apply(
      { logger: { info: () => undefined, warn: () => undefined } } as never,
      {
        detected: { ...base, revising: false },
        formValues: { action: 'agent' },
        iteration: 0,
        previousIterations: [],
        llmOutput:
          '{"amendedSpec":"Earlier change","scopeQuestions":["Proceed?"]}\n{"scopeQuestions":[]}',
      },
    );
    expect(out.spec).toBe(base.spec);
    expect(out.scopeQuestions).toBeUndefined();
  });

  it('applies the final amendment without carrying a draft question into the gate', async () => {
    const out = await resolveSpecWarningsStep.apply(
      { logger: { info: () => undefined, warn: () => undefined } } as never,
      {
        detected: { ...base, revising: false },
        formValues: { action: 'agent' },
        iteration: 0,
        previousIterations: [],
        llmOutput:
          '{"amendedSpec":"DRAFT","scopeQuestions":["Proceed?"]}\n{"amendedSpec":"FINAL","accepted":["a"],"rejected":[]}',
      },
    );
    expect(out.spec).toBe('FINAL');
    expect(out.scopeQuestions).toBeUndefined();
  });

  it('preserves explicit scope questions for the user gate', async () => {
    const out = await resolveSpecWarningsStep.apply(
      { logger: { info: () => undefined, warn: () => undefined } } as never,
      {
        detected: { ...base, revising: false },
        formValues: { action: 'agent' },
        iteration: 0,
        previousIterations: [],
        llmOutput: {
          amendedSpec: 'SPEC',
          scopeQuestions: ['May we remove Navigation despite the permission constraint?'],
        },
      },
    );
    expect(out.scopeQuestions).toEqual([
      'May we remove Navigation despite the permission constraint?',
    ]);
    expect(out.spec).toBe('SPEC');
  });

  it('auto-submits the default "continue as-is" when revising', () => {
    const schema = resolveSpecWarningsStep.form!(ctx, { ...base, revising: true })!;
    expect(schema.autoSubmit).toBe(true);
    const action = schema.fields.find((f) => f.id === 'action') as { default?: string };
    expect(action.default).toBe('continue');
  });

  it('shows an incomplete audit before gate 1 even when revising', () => {
    const schema = resolveSpecWarningsStep.form!(ctx, {
      ...base,
      revising: true,
      auditIncomplete: true,
    })!;
    expect(schema.autoSubmit).toBeUndefined();
  });

  it('gates on the first pass (no outstanding spec rejection)', () => {
    const schema = resolveSpecWarningsStep.form!(ctx, { ...base, revising: false })!;
    expect(schema.autoSubmit).toBeUndefined();
  });
});
