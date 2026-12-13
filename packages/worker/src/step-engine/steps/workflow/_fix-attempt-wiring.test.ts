import { describe, expect, it } from 'vitest';
import { phase2ImplementStep } from './07-phase-2-implement.js';
import { fixCoderPrompt } from '../../dag-executor.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';
import { buildFixLoopEscalationSchema, buildOscillationEscalationSchema } from './_fix-loop.js';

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
  it('both escalation forms carry the host attempt row without adding an input', () => {
    const row = { label: 'Fix attempts', status: 'info' as const, body: '| Round | Cause |' };
    const cap = buildFixLoopEscalationSchema as (
      ...args: unknown[]
    ) => ReturnType<typeof buildFixLoopEscalationSchema>;
    const osc = buildOscillationEscalationSchema as (
      ...args: unknown[]
    ) => ReturnType<typeof buildOscillationEscalationSchema>;
    expect(cap('check', 'bad', 5, undefined, false, undefined, row).statusSummary).toContainEqual(
      row,
    );
    expect(
      osc('a', 'b', 'bad', 'bad', undefined, undefined, undefined, undefined, row).statusSummary,
    ).toContainEqual(row);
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
