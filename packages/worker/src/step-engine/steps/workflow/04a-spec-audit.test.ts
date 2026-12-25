import { describe, it, expect } from 'vitest';
import { preReportGate } from '../_pre-report-gate.js';
import { specAuditStep } from './04a-spec-audit.js';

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
