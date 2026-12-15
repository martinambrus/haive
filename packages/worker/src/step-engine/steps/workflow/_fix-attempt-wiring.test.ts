import { describe, expect, it } from 'vitest';
import { phase2ImplementStep } from './07-phase-2-implement.js';
import { fixCoderPrompt } from '../../dag-executor.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';

// Existing public seams: these fail on main for behavior, independently of the new helper's existence.
describe('attempt wiring at existing boundaries', () => {
  it('07 requests a claim and carries earlier attempts alongside its diagnosis', () => {
    const p = phase2ImplementStep.llm!.buildPrompt({
      detected: {
        round: 1,
        fixContext: 'diagnosis',
        spec: '',
        attemptsContext: 'Attempts so far: sentinel',
      },
      formValues: {},
    } as never);
    expect(p).toContain('fix_attempt');
    expect(p).toContain('Attempts so far: sentinel');
  });
  it('the DAG fix coder requests the same claim', () => {
    expect(fixCoderPrompt({ issueKey: 'I1' } as never, [], '')).toContain('fix_attempt');
  });
  it('Gate 2 carries the same row', () => {
    const row = { label: 'Fix attempts', status: 'info' as const, body: '| Round | Cause |' };
    const schema = gate2VerifyApprovalStep.form!(
      {} as never,
      {
        verify: {},
        validation: null,
        testManagement: null,
        browser: null,
        codeReview: null,
        codeAudit: null,
        adversarial: null,
        liveBrowser: null,
        attemptsSummary: row,
      } as never,
    )!;
    expect(schema.statusSummary).toContainEqual(row);
  });
});
