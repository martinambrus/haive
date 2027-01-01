import { describe, it, expect } from 'vitest';
import { preReportGate } from '../_pre-report-gate.js';
import { specAuditStep } from './04a-spec-audit.js';

describe('04a spec audit reports', () => {
  const apply = (llmOutput: unknown) => specAuditStep.apply({} as never, { llmOutput } as never);

  it.each([
    'No report.',
    '{"findings":[{"severity":"high","comment":"gap"}]}\n{"findings":[',
    '{"findings":[]}\n{"findings":[{"severity":"high","comment":"missing rollback"}',
    '{"findings":[',
    '{"findings":[]}\n{"findings":false}',
    '{"findings":[]}\n{"findings":[],}',
    '{"findings":[{"comment":"  "}]}',
  ])('marks an unreadable report incomplete for %s', async (raw) => {
    await expect(apply(raw)).resolves.toEqual({ incomplete: true, findings: [] });
  });

  it.each([
    '{"findings":[{"severity":"high","comment":"missing rollback"}',
    '{"findings":[null,{"severity":"high","comment":"missing rollback"}]}',
  ])('keeps recovered findings from a partial report for %s', async (raw) => {
    await expect(apply(raw)).resolves.toMatchObject({
      incomplete: true,
      findings: [{ severity: 'high', comment: 'missing rollback' }],
    });
  });

  it('keeps readable empty reports and the bypass clean', async () => {
    await expect(apply('{"findings":[]}')).resolves.toEqual({ findings: [] });
    await expect(apply(specAuditStep.llm!.bypassStub!({} as never))).resolves.toEqual({
      findings: [],
    });
  });
});

describe('pre-report gate: 04a', () => {
  const SEVERITY =
    'Defend the chosen severity: "high" only for a gap or mistake that would leave an implementation wrong or incomplete, or leave the implementer stuck; otherwise "medium". Use no other severity.';
  const GATE = preReportGate({
    citation:
      'Cite the spec section the finding is about; for a claim about the code, also the file and line you read.',
    severity: SEVERITY,
    outOfScope: 'Report a valid out-of-scope improvement under `## INSIGHTS`, never in `findings`.',
  });

  it('appends the gate once, before the spec', () => {
    const prompt = specAuditStep.llm!.buildPrompt!({ detected: { spec: 'SPEC' } } as never);
    expect(prompt.split(GATE)).toHaveLength(2);
    expect(prompt.indexOf(GATE)).toBeLessThan(prompt.indexOf('=== Spec to audit ==='));
    expect(SEVERITY).not.toMatch(/block/i);
  });
});
