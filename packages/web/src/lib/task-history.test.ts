import { describe, expect, it } from 'vitest';
import {
  buildTaskHistory,
  historyDividerAfter,
  historyVisitDivider,
  type HistoryStep,
} from './task-history';
import type { TaskEvent } from './api-client';

const endedAt = '2026-10-05T12:32:30.000Z';
function step(patch: Partial<HistoryStep> = {}): HistoryStep {
  return {
    id: 'implement-round-3',
    stepId: '07-phase-2-implement',
    title: 'Phase 2: Implement',
    round: 3,
    usesCli: true,
    cliInvocationCount: 1,
    status: 'done',
    output: null,
    warningMessage: null,
    degradedNote: null,
    startedAt: '2026-10-05T11:00:00.000Z',
    endedAt,
    ...patch,
  };
}
function fixEvent(patch: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: 'event-1',
    taskId: 'task-1',
    taskStepId: 'implement-round-3',
    eventType: 'fix_loop.requested',
    createdAt: '2026-10-05T12:32:31.000Z',
    payload: { diagnosis: 'Recovery-marker deletion failed. Further details.' },
    ...patch,
  };
}
const entry = (patch: Partial<HistoryStep>, events: TaskEvent[] = []) =>
  buildTaskHistory([step(patch)], events)[0]!;

describe('previous-visit divider', () => {
  const entries = buildTaskHistory([
    step({ id: 'first', endedAt: '2026-10-05T12:00:00Z' }),
    step({ id: 'second', endedAt: '2026-10-05T12:01:00Z' }),
    step({ id: 'third', endedAt: '2026-10-05T12:02:00Z' }),
  ]);
  it('omits the divider for a first visit or invalid stored boundary', () => {
    expect(historyDividerAfter(entries, null)).toBeNull();
    expect(historyDividerAfter(entries, NaN)).toBeNull();
  });
  it('places one divider after the last outcome present on the previous visit', () => {
    expect(historyDividerAfter(entries, Date.parse('2026-10-05T12:01:00Z'))).toBe('second');
  });
  it('omits the divider when there are no newer or no previous outcomes', () => {
    expect(historyDividerAfter(entries, Date.parse('2026-10-05T12:02:00Z'))).toBeNull();
    expect(historyDividerAfter(entries, Date.parse('2026-10-05T11:59:00Z'))).toBeNull();
    expect(historyDividerAfter([], Date.parse(endedAt))).toBeNull();
  });
});

describe('hydrated visit boundary', () => {
  const through = Date.parse('2026-10-05T12:32:30Z');
  const openedAt = Date.parse('2026-10-05T13:00:00Z');
  const steps = [
    step({ id: 'earlier', endedAt: '2026-10-05T12:00:00Z' }),
    step({ stepId: '07c-ddev-reconcile', usesCli: false, cliInvocationCount: 0 }),
    step({ id: 'newer', endedAt: '2026-10-05T12:45:00Z' }),
  ];
  it('places the boundary after an already-seen deterministic request once events arrive', () => {
    expect(historyVisitDivider(steps, [fixEvent()], through, openedAt)).toBe('implement-round-3');
  });
  it('does not create a boundary from fix requests recorded during the current visit', () => {
    const snapshot = steps.slice(0, 2);
    expect(
      historyVisitDivider(
        snapshot,
        [fixEvent({ createdAt: '2026-10-05T13:00:01Z' })],
        Date.parse('2026-10-05T12:00:00Z'),
        openedAt,
      ),
    ).toBeNull();
    expect(historyVisitDivider(steps, [fixEvent()], null, openedAt)).toBeNull();
  });
});

describe('implementation overview', () => {
  it.each([
    { findings: [], message: 'Secret sweep incomplete. The report could not be read.' },
    {
      findings: [{ issue: 'private detail' }],
      message: 'Secret sweep incomplete. 1 finding recovered.',
    },
  ])('shows incomplete secret sweeps in history (%#)', ({ findings, message }) => {
    const stepId = '07_7-secret-sweep';
    expect(entry({ stepId, output: { incomplete: true, findings } })).toMatchObject({
      tone: 'warning',
      message,
    });
    expect(buildTaskHistory([step({ stepId, output: { swept: true, findings } })])).toEqual([]);
  });

  it.each([
    ['retry', 'Attempt 2 of 3: the run produced nothing this step could use'],
    ['codex fallback', 'Codex app-server unavailable; using exec fallback.'],
    ['merge recovery', 'An earlier cancelled task left an open merge; it was aborted.'],
    ['merge cleanup', 'The base worktree was kept because git would not remove it.'],
    ['merge upstream', 'The branch was pushed but its upstream could not be set.'],
    ['merge fallback', "Haive's own files in the merge fell back on a side."],
    ['fixer leftovers', 'Unrelated fixer edits were kept for inspection.'],
    ['revert', 'Some project state changes could not be reverted.'],
    ['saved CLI skip', 'The saved CLI could not launch; another CLI ran instead.'],
    ['RAG CPU', 'Embedding model is running on CPU.'],
    ['RAG lexical-only', 'This repository is set to lexical-only RAG.'],
    ['RAG degraded', 'RAG embeddings are failing for this repository.'],
  ])('keeps the recorded outcome independent of a %s note', (_kind, warningMessage) => {
    expect(entry({ warningMessage, output: { testsPassed: true } })).toMatchObject({
      message: 'Tests passed.',
      tone: 'success',
    });
    expect(entry({ warningMessage })).toMatchObject({
      message: 'The agent completed a fix pass.',
      tone: 'neutral',
    });
    expect(entry({ warningMessage, output: { test: { ran: true, passed: false } } })).toMatchObject(
      {
        message: 'Verification found failing checks.',
        tone: 'warning',
      },
    );
  });

  it('includes a pinned module fix target without output roles or filesTouched', () => {
    const custom = step({ stepId: 'module.fix-demo.repair', isPinnedFixTarget: true, output: {} });
    expect(buildTaskHistory([custom])).toMatchObject([
      { message: 'The agent completed a fix pass.', round: 3 },
    ]);
    expect(buildTaskHistory([{ ...custom, isPinnedFixTarget: undefined }])).toEqual([]);
    expect(buildTaskHistory([step()])[0]?.message).toBe('The agent completed a fix pass.');
  });
  it('keeps separate rounds and sorts from first to last by completion time', () => {
    const history = buildTaskHistory([
      step(),
      step({ id: 'round-0', round: 0, endedAt: '2026-10-05T12:00:00Z' }),
      step({ id: 'review', round: 0, endedAt: '2026-10-05T12:31:00Z' }),
    ]);
    expect(history.map((e) => e.id)).toEqual(['round-0', 'review', 'implement-round-3']);
    expect(history.at(-1)).toMatchObject({ timestamp: endedAt, round: 3 });
  });
  it('omits skipped, live, pending and unended rows', () => {
    expect(
      buildTaskHistory([
        step({ status: 'skipped' }),
        step({ status: 'running' }),
        step({ status: 'waiting_cli' }),
        step({ status: 'pending' }),
        step({ endedAt: null }),
        step({ endedAt: 'invalid' }),
      ]),
    ).toEqual([]);
  });
  it('hides successful deterministic steps even if they carry a curated recap or warning', () => {
    expect(
      buildTaskHistory([
        step({
          usesCli: false,
          cliInvocationCount: 0,
          output: { summary: 'Reconciled the environment.' },
        }),
        step({ usesCli: false, cliInvocationCount: 0, warningMessage: 'A nonfatal warning.' }),
        step({
          usesCli: false,
          cliInvocationCount: 0,
          output: { test: { ran: true, passed: true } },
        }),
      ]),
    ).toEqual([]);
  });
  it('hides CLI-capable steps that ran no agent, including degraded deterministic checks', () => {
    expect(
      buildTaskHistory([
        step({ cliInvocationCount: 0 }),
        step({ cliInvocationCount: 0, degradedNote: 'No verification check ran.' }),
      ]),
    ).toEqual([]);
  });
  it('keeps deterministic failures and explicit failing checks', () => {
    const history = buildTaskHistory([
      step({ id: 'setup', usesCli: false, cliInvocationCount: 0, status: 'failed' }),
      step({
        id: 'check',
        usesCli: false,
        cliInvocationCount: 0,
        output: { test: { ran: true, passed: false } },
      }),
    ]);
    expect(history).toHaveLength(2);
    expect(history.find((e) => e.id === 'setup')).toMatchObject({
      tone: 'error',
      message: 'This step failed.',
    });
    expect(history.find((e) => e.id === 'check')?.message).toContain('failing checks');
  });
  it('keeps a deterministic step that requested a fix round', () => {
    expect(entry({ usesCli: false, cliInvocationCount: 0 }, [fixEvent()])).toMatchObject({
      tone: 'error',
      message: 'Another implementation pass was requested.',
    });
  });
  it('summarizes the audit without exposing long findings, paths or ellipses', () => {
    const result = entry({
      output: {
        audited: true,
        findings: [
          {
            severity: 'medium',
            issue:
              'The added post-start hook runs Composer on every DDEV startup. ' +
              'Long details. '.repeat(30),
            path: '.haive/spec.md',
          },
        ],
      },
    });
    expect(result.message).toBe('The audit found 1 medium-severity finding.');
    expect(result.message).not.toMatch(/Composer|haive|…/);
  });
  it('reports the count and highest severity for mixed reviewer findings', () => {
    expect(
      entry({
        output: {
          reviewed: true,
          peer: { findings: [{ severity: 'low', issue: 'Cosmetic concern.' }] },
          security: { findings: [{ severity: 'high', issue: 'Real defect.' }] },
        },
      }).message,
    ).toBe('The review found 2 findings (highest severity: high).');
  });
  it('keeps findings separate from an actual fix-round request', () => {
    const output = {
      blocking: false,
      peer: {
        findings: [{ severity: 'critical', upstream: 'third-party', issue: 'Upstream defect.' }],
      },
    };
    expect(entry({ output })).toMatchObject({
      tone: 'warning',
      message: 'The review found 1 critical-severity finding.',
    });
    expect(entry({ output: { ...output, blocking: true } }).message).not.toContain(
      'Fix round requested.',
    );
    expect(entry({ output: { ...output, blocking: true } }, [fixEvent()]).message).toContain(
      'Fix round requested.',
    );
  });
  it('does not claim adversarial QA requested a fix before the human review gate decides', () => {
    expect(
      entry({
        stepId: '08d-adversarial-qa',
        output: {
          ran: true,
          blocking: true,
          findings: [{ severity: 'high', category: 'security', impact: 'Reported risk.' }],
        },
      }),
    ).toMatchObject({ tone: 'warning', message: 'The review found 1 high-severity finding.' });
    expect(
      entry({ stepId: '08d2-adversarial-qa-review', output: { decision: 'fix' } }),
    ).toMatchObject({
      tone: 'error',
      message: 'QA review requested fixes.',
    });
  });
  it('counts reviewer reports rather than claiming they are unique bugs', () => {
    expect(
      entry({
        output: {
          peer: { findings: [{ severity: 'high', issue: 'Same defect.' }] },
          security: { findings: [{ severity: 'high', issue: 'Same defect.' }] },
        },
      }).message,
    ).toBe('The review found 2 high-severity findings.');
  });
  it('excludes refuted findings from the reported count', () => {
    expect(
      entry({
        output: {
          peer: {
            findings: [
              { severity: 'critical', refuted: true, issue: 'Disproved bug.' },
              { severity: 'low', issue: 'Remaining advisory.' },
            ],
          },
        },
      }).message,
    ).toBe('The review found 1 low-severity finding.');
  });
  it('reports approval only when all reviewer verdicts explicitly approve', () => {
    const output = {
      reviewed: true,
      blocking: false,
      peer: { verdict: 'APPROVE', findings: [] },
      security: { verdict: 'SECURE', findings: [] },
      extraLenses: [{ verdict: 'APPROVE', findings: [] }],
    };
    expect(entry({ output })).toMatchObject({
      tone: 'success',
      message: 'All reviewers approved; no issues found.',
    });
    expect(entry({ output: { ...output, security: { verdict: 'UNPARSEABLE' } } }).tone).toBe(
      'neutral',
    );
    expect(entry({ output: { ...output, reviewIncomplete: true } }).tone).toBe('warning');
    expect(entry({ output: { ...output, coverage: { truncated: true } } }).tone).toBe('warning');
    expect(entry({ output: { ...output, advisoryVerdict: true } }).tone).toBe('warning');
    expect(entry({ output: { ...output, refutedCount: 2 } }).message).toContain('refuted');
  });
  it('distinguishes applied fixes, unresolved findings and clean validation', () => {
    expect(
      entry({
        output: { verdict: 'VALID', fixesApplied: ['Added marker verification.', 'Added tests.'] },
      }).message,
    ).toBe('Validation applied 2 fixes.');
    expect(entry({ output: { verdict: 'VALID', fixesApplied: [] } }).message).toBe(
      'No issues found; nothing to fix.',
    );
    expect(
      entry({
        output: {
          verdict: 'ISSUES_FOUND',
          fixesApplied: ['Partial repair.'],
          issues: [{ description: 'Deletion still fails.', severity: 'high' }],
        },
      }).message,
    ).toBe('Validation found 1 high-severity finding.');
    expect(entry({ output: { verdict: 'UNPARSEABLE' } }).tone).toBe('warning');
  });
  it('discloses excluded dimensions on valid results, including results that applied fixes', () => {
    const output = { verdict: 'VALID', excludedDimensions: ['security'] };
    expect(entry({ stepId: '07b-phase-4-validate', output })).toMatchObject({
      tone: 'warning',
      message: 'Selected dimensions passed; some dimensions were excluded.',
    });
    expect(entry({ output: { ...output, fixesApplied: ['One fix.'] } })).toMatchObject({
      tone: 'warning',
      message: 'Validation applied 1 fix; some dimensions were excluded.',
    });
    expect(entry({ output: { verdict: 'VALID', excludedDimensions: [] } }).tone).toBe('success');
  });
  it('keeps an unresolved validation verdict ahead of partial fixes even without issue details', () => {
    expect(
      entry({
        stepId: '07b-phase-4-validate',
        output: { verdict: 'ISSUES_FOUND', fixesApplied: ['Partial fix.'], issues: [] },
      }),
    ).toMatchObject({ tone: 'warning', message: 'Validation found issues.' });
  });
  it.each([
    { findings: [], message: 'Audit incomplete. The report could not be read.' },
    {
      findings: [{ severity: 'high', comment: 'missing rollback' }],
      message: 'Audit incomplete; 1 finding recovered from a partial report.',
    },
  ])('shows an incomplete spec audit in history (%#)', ({ findings, message }) => {
    expect(
      entry({ stepId: '04a-spec-audit', output: { incomplete: true, findings } }),
    ).toMatchObject({ tone: 'warning', message });
  });

  it('warns when the audit report was unreadable', () => {
    expect(
      entry({
        stepId: '08c2-code-audit',
        output: { audited: true, incomplete: true, findings: [] },
      }),
    ).toMatchObject({
      tone: 'warning',
      message: 'Audit incomplete. The report could not be read.',
    });
  });
  it('counts the findings a partial audit report recovered', () => {
    expect(
      entry({
        stepId: '08c2-code-audit',
        output: {
          audited: true,
          incomplete: true,
          findings: [{ severity: 'critical', path: 'src/a.ts', issue: 'drops the row' }],
        },
      }),
    ).toMatchObject({
      tone: 'warning',
      message: 'Audit incomplete; 1 finding recovered from a partial report.',
    });
  });
  it('does not treat an empty audit as proof that a usable report was clean', () => {
    expect(
      entry({ stepId: '08c2-code-audit', output: { audited: true, findings: [] } }),
    ).toMatchObject({
      tone: 'neutral',
      message: 'The audit recorded no findings.',
    });
  });
  it('counts persisted audit findings even when the issue prose is missing', () => {
    expect(
      entry({
        stepId: '08c2-code-audit',
        output: {
          audited: true,
          findings: [{ severity: 'medium', path: 'src/main.ts', fix: 'Suggested repair.' }],
        },
      }),
    ).toMatchObject({ tone: 'warning', message: 'The audit found 1 medium-severity finding.' });
  });
  it('does not count an incomplete browser health check as a failed check', () => {
    const result = entry({
      stepId: '08a-browser-verify',
      output: { ran: true, skipped: false, passed: false, verificationIncomplete: true },
    });
    expect(result.tone).toBe('warning');
    expect(result.message).not.toContain('failing checks');
  });

  it('qualifies manual, incomplete and unknown browser results before claiming a pass', () => {
    const output = { ran: true, skipped: false, passed: true };
    expect(
      entry({ stepId: '08a-browser-verify', output: { ...output, method: 'manual' } }),
    ).toMatchObject({
      tone: 'neutral',
      message: 'A manual browser checklist was prepared.',
    });
    for (const fixesApplied of [[], ['A repair.']]) {
      expect(
        entry({
          stepId: '08a-browser-verify',
          output: { ...output, method: 'mcp', verificationIncomplete: true, fixesApplied },
        }),
      ).toMatchObject({
        tone: 'warning',
        message: 'Browser verification lacks test evidence.',
      });
    }
    expect(entry({ stepId: '08a-browser-verify', output })).toMatchObject({
      tone: 'warning',
      message: 'No confirmed browser verdict was recorded.',
    });
    for (const method of ['mcp', 'interactive', 'headless']) {
      expect(
        entry({
          stepId: '08a-browser-verify',
          output: { ...output, method, verificationIncomplete: false },
        }),
      ).toMatchObject({
        tone: 'success',
        message: 'Browser verification passed.',
      });
    }
  });
  it('identifies browser fixes and the confirmed browser-pass outcome', () => {
    for (const method of ['mcp', 'interactive', 'headless']) {
      expect(
        entry({
          stepId: '08a-browser-verify',
          output: {
            ran: true,
            skipped: false,
            passed: true,
            method,
            fixesApplied: ['Repair one.', 'Repair two.'],
          },
        }),
      ).toMatchObject({ tone: 'success', message: 'Browser verification passed after 2 fixes.' });
    }
    expect(
      entry({
        stepId: '08a-browser-verify',
        output: { ran: true, skipped: false, passed: true, fixesApplied: ['Repair.'] },
      }).tone,
    ).toBe('warning');
  });
  it('omits unavailable or skipped browser checks rather than interpreting their pass-through flag', () => {
    for (const cliInvocationCount of [0, 1]) {
      for (const output of [
        { ran: false, skipped: true, passed: false },
        { ran: true, skipped: true, passed: false },
        { ran: false, skipped: false, passed: false },
      ]) {
        expect(
          buildTaskHistory([step({ stepId: '08a-browser-verify', cliInvocationCount, output })]),
        ).toEqual([]);
      }
    }
    expect(
      entry({
        stepId: '08a-browser-verify',
        cliInvocationCount: 0,
        output: { ran: true, skipped: false, passed: false },
      }),
    ).toMatchObject({ tone: 'warning', message: 'Verification found failing checks.' });
  });
  it('keeps ordinary spec audits outside the implementation history across all rounds', () => {
    const history = buildTaskHistory([
      step({ id: 'early-error', stepId: '01c-ddev-env', status: 'failed' }),
      step({ id: 'model-health', stepId: '00-model-health-workflow', output: { ok: true } }),
      step({ id: 'discovery', stepId: '03-phase-0a-discovery' }),
      step({
        id: 'spec-audit',
        stepId: '04a-spec-audit',
        output: { findings: [{ severity: 'high', comment: 'missing rollback' }] },
        warningMessage: 'Audit incomplete.',
      }),
      step({ id: 'spec', stepId: '05-phase-0b5-spec-quality', output: { verdict: 'APPROVED' } }),
      step({ id: 'dag', stepId: '06c-dag-execute' }),
      step({ id: 'implement', round: 0 }),
      step({ id: 'validate', stepId: '07b-phase-4-validate', output: { verdict: 'VALID' } }),
      step({ id: 'gate2', stepId: '09-gate-2-verify-approval', output: { decision: 'approve' } }),
      step({ id: 'commit', stepId: '10-gate-3-commit', status: 'failed' }),
      step({ id: 'learn', stepId: '11-phase-8-learning' }),
      step({ id: 'cleanup', stepId: '12-worktree-cleanup', status: 'failed' }),
      step({ id: 'onboarding', stepId: '07-unrelated-onboarding-step', status: 'failed' }),
      step({ id: 'fix-pass', round: 4 }),
    ]);
    expect(history.map((e) => e.id).sort()).toEqual(['fix-pass', 'gate2', 'implement', 'validate']);
  });
  it('hides in-scope agent steps without an actionable result instead of showing generic completion', () => {
    expect(
      buildTaskHistory([
        step({ stepId: '08a-browser-setup', output: {} }),
        step({
          stepId: '08b-test-management',
          output: { testsCreated: [], testsUpdated: [], testsPassed: null },
        }),
      ]),
    ).toEqual([]);
  });
  it.each([null, true, false])(
    'warns about an unreadable test report with testsPassed=%s',
    (testsPassed) => {
      expect(
        entry({
          stepId: '08b-test-management',
          output: { incomplete: true, testsPassed },
        }),
      ).toMatchObject({
        tone: 'warning',
        message: expect.stringContaining('The test report could not be read.'),
      });
    },
  );
  it('shows a rejected verification gate even before its fix event arrives', () => {
    expect(
      entry({
        stepId: '09-gate-2-verify-approval',
        usesCli: false,
        cliInvocationCount: 0,
        output: { decision: 'reject', feedback: 'Long details.' },
      }),
    ).toMatchObject({
      tone: 'error',
      message: 'Verification was rejected; fixes requested.',
    });
    expect(
      buildTaskHistory([
        step({
          stepId: '09-gate-2-verify-approval',
          usesCli: false,
          cliInvocationCount: 0,
          output: { decision: 'approve' },
        }),
      ]),
    ).toEqual([]);
  });
  it.each([
    ['stub', "The simplifier's report could not be read."],
    ['fixup', "The fixup agent's report could not be read."],
  ])('warns about an incomplete simplification report from %s', (source, message) => {
    expect(
      entry({
        stepId: '07a-code-simplify',
        output: {
          ran: true,
          source,
          incomplete: true,
          filesSimplified: source === 'fixup' ? ['a.php'] : [],
        },
      }),
    ).toMatchObject({ tone: 'warning', message });
  });

  it('gives simplification and browser verification explicit short outcomes', () => {
    expect(
      entry({ stepId: '07a-code-simplify', output: { ran: true, noChangesNeeded: true } }).message,
    ).toBe('The simplifier found no changes needed.');
    expect(
      entry({ stepId: '07a-code-simplify', output: { ran: true, filesSimplified: ['a.php'] } })
        .message,
    ).toBe('The agent simplified 1 file.');
    expect(
      entry({
        stepId: '08a-browser-verify',
        output: { ran: true, skipped: false, passed: true, method: 'headless' },
      }).message,
    ).toBe('Browser verification passed.');
  });
  it('keeps adversarial QA findings and incomplete coverage distinct from a clean result', () => {
    expect(
      entry({
        stepId: '08d-adversarial-qa',
        output: {
          ran: true,
          qaIncomplete: false,
          findings: [{ severity: 'medium', category: 'security', impact: 'Long details.' }],
        },
      }).message,
    ).toBe('The review found 1 medium-severity finding.');
    expect(
      entry({
        stepId: '08d-adversarial-qa',
        output: { ran: true, qaIncomplete: true, findings: [] },
      }).tone,
    ).toBe('warning');
    expect(
      entry({
        stepId: '08d-adversarial-qa',
        output: { ran: true, qaIncomplete: false, findings: [] },
      }).message,
    ).toBe('Adversarial QA found no issues.');
  });
  const approved = {
    reviewed: true,
    peer: { verdict: 'APPROVE' },
    security: { verdict: 'SECURE' },
  };
  const failedScan = { listed: 3, total: 3, truncated: false, scanFailed: true };
  it.each([
    [
      '07b capped',
      '07b-phase-4-validate',
      { verdict: 'VALID', changedFilesCoverage: { listed: 2, total: 3 } },
    ],
    [
      '07b scan failure',
      '07b-phase-4-validate',
      { verdict: 'VALID', changedFilesCoverage: { listed: 3, total: 3, scanFailed: true } },
    ],
    ['08c scan failure', '08c-code-review', { ...approved, coverage: failedScan }],
    ['08c2 scan failure', '08c2-code-audit', { audited: true, findings: [], coverage: failedScan }],
    [
      '08d scan failure',
      '08d-adversarial-qa',
      { ran: true, qaIncomplete: false, findings: [], coverage: failedScan },
    ],
  ])('does not read %s as a clean result', (_kind, stepId, output) => {
    expect(entry({ stepId, output })).toMatchObject({
      tone: 'warning',
      message: 'Review incomplete; some changes were not checked.',
    });
  });
  it('counts findings reported over a capped validation', () => {
    expect(
      entry({
        stepId: '07b-phase-4-validate',
        output: {
          verdict: 'VALID',
          issues: [{ severity: 'low', description: 'Advisory.' }],
          changedFilesCoverage: { listed: 2, total: 3 },
        },
      }),
    ).toMatchObject({ tone: 'warning', message: 'Review incomplete; 1 finding reported.' });
  });
  it('keeps a validation that covered every changed file clean', () => {
    expect(
      entry({
        stepId: '07b-phase-4-validate',
        output: { verdict: 'VALID', changedFilesCoverage: { listed: 3, total: 3 } },
      }),
    ).toMatchObject({ tone: 'success', message: 'No issues found; nothing to fix.' });
  });
  const validWith = (...statuses: string[]) => ({
    verdict: 'VALID',
    dimensions: ['correctness', 'style'].map((name, i) => ({ name, status: statuses[i] })),
    changedFilesCoverage: { listed: 3, total: 3 },
  });
  it.each([
    [
      'one failed dimension',
      validWith('FAIL', 'PASS'),
      'success',
      'Valid; dimension correctness reported FAIL.',
    ],
    [
      'two failed dimensions',
      validWith('FAIL', 'FAIL'),
      'success',
      'Valid; dimensions correctness, style reported FAIL.',
    ],
    [
      'a failed dimension among excluded ones',
      { ...validWith('FAIL', 'PASS'), excludedDimensions: ['security'] },
      'warning',
      'Valid; dimension correctness reported FAIL; some dimensions were excluded.',
    ],
    [
      'no failed dimension',
      validWith('PASS', 'N/A'),
      'success',
      'No issues found; nothing to fix.',
    ],
    [
      'a failed dimension after a fix',
      { ...validWith('FAIL', 'PASS'), fixesApplied: ['Renamed a variable.'] },
      'success',
      'Validation applied 1 fix; dimension correctness reported FAIL.',
    ],
    [
      'fixes and no failed dimension',
      { ...validWith('PASS', 'PASS'), fixesApplied: ['a', 'b'] },
      'success',
      'Validation applied 2 fixes.',
    ],
    [
      'a failed dimension over a capped list',
      { ...validWith('FAIL', 'PASS'), changedFilesCoverage: { listed: 2, total: 3 } },
      'warning',
      'Review incomplete; some changes were not checked.',
    ],
  ])('words a VALID validation with %s', (_kind, output, tone, message) => {
    expect(entry({ stepId: '07b-phase-4-validate', output })).toMatchObject({ tone, message });
  });
  const passedRun = { ran: true, skipped: false, method: 'mcp', passed: true };
  const listed = { description: 'Save does nothing.' };
  it.each([
    [
      'one listed failure',
      { ...passedRun, failures: [listed] },
      'warning',
      'Browser verification incomplete; 1 failure listed.',
    ],
    [
      'two listed failures after a fix',
      { ...passedRun, failures: [listed, listed], fixesApplied: ['Repair.'] },
      'warning',
      'Browser verification incomplete; 2 failures listed.',
    ],
    [
      'an unstyled page',
      { ...passedRun, failures: [], visualVerdict: 'UNSTYLED' },
      'warning',
      'Browser verification incomplete; the page rendered unstyled.',
    ],
    [
      'no failure and a styled page',
      { ...passedRun, failures: [], visualVerdict: 'STYLED' },
      'success',
      'Browser verification passed.',
    ],
  ])('words a passed browser run with %s', (_kind, output, tone, message) => {
    expect(entry({ stepId: '08a-browser-verify', output })).toMatchObject({ tone, message });
  });
  it('does not invent success for absent, null, skipped or stubbed checks', () => {
    expect(entry({ output: { testsPassed: null, passed: true } }).tone).toBe('neutral');
    expect(entry({ output: { test: { ran: false, passed: true } } }).tone).toBe('neutral');
    expect(
      entry({ output: { test: { ran: true, passed: true }, lint: { ran: false } } }),
    ).toMatchObject({ tone: 'warning', message: 'Checks passed; some checks were skipped.' });
    expect(entry({ output: { source: 'stub', verdict: 'VALID' } }).tone).toBe('warning');
    expect(entry({ output: { runtimeSmoke: { ran: true, passed: false } } }).message).toContain(
      'failing checks',
    );
    expect(entry({ output: { test: { ran: true, passed: true } } }).tone).toBe('success');
  });
  it('flags a failure that only the second lint runner reports', () => {
    const output = {
      test: { ran: true, passed: true },
      lint: { ran: true, passed: true },
      phpLint: { ran: true, passed: false },
    };
    expect(entry({ output }).message).toContain('failing checks');
    expect(entry({ output: { ...output, phpLint: undefined } }).tone).toBe('success');
  });
  it('keeps legacy insight application unconfirmed per item', () => {
    const result = entry({
      stepId: '08e-insights-triage',
      output: { implemented: true, selected: [{ id: 'i-1' }], changes: ['Edited a.ts'] },
    });
    expect(result.message).toBe('Application outcomes were not confirmed per insight.');
    expect(result.tone).toBe('warning');
  });
  it.each([0, 1])(
    'omits an empty insight checkpoint even with %s historical CLI runs',
    (cliInvocationCount) => {
      expect(
        buildTaskHistory([
          step({
            stepId: '08e-insights-triage',
            cliInvocationCount,
            output: { version: 1, items: [], selected: [], implemented: false },
          }),
        ]),
      ).toEqual([]);
    },
  );
  it('reports partial insight outcomes without claiming every selection was implemented', () => {
    const result = entry({
      stepId: '08e-insights-triage',
      output: {
        version: 1,
        implemented: true,
        items: [
          { id: 'one', outcome: 'applied' },
          { id: 'two', outcome: 'not_applied' },
          { id: 'three', outcome: 'unconfirmed' },
        ],
      },
    });
    expect(result.message).toBe(
      'Agent report: 1 applied, 0 already handled, 1 not applied, 1 unconfirmed.',
    );
    expect(result.tone).toBe('warning');
  });
  it('counts a bounded automatic batch from its whole-batch totals', () => {
    const result = entry({
      stepId: '08e-insights-triage',
      output: {
        version: 1,
        implemented: true,
        items: Array.from({ length: 30 }, (_, i) => ({ id: `i-${i}`, outcome: 'applied' })),
        itemsOmitted: 2,
        itemCounts: { applied: 31, already_handled: 0, not_applied: 0, unconfirmed: 1 },
      },
    });
    expect(result.message).toBe(
      'Agent report: 31 applied, 0 already handled, 0 not applied, 1 unconfirmed.',
    );
    expect(result.tone).toBe('warning');
  });
  it('describes a fix pass concisely without reprinting the implementation recap', () => {
    const output = {
      filesTouched: ['a.php', 'b.php'],
      summary: 'Opravené falošné hlásenie úspechu. ' + 'More details. '.repeat(80),
    };
    expect(entry({ output }).message).toBe('The agent completed a fix pass (2 files changed).');
    expect(entry({ round: 0, output }).message).toBe(
      'The agent implemented the changes (2 files changed).',
    );
  });
  it('ignores an old fix request after the same row finishes a manual retry', () => {
    expect(
      entry({ startedAt: '2026-10-05T12:45:00Z', endedAt: '2026-10-05T13:00:00Z' }, [fixEvent()])
        .tone,
    ).toBe('neutral');
  });
  it('retains a deterministic fix request when an escalation gate finishes the same attempt later', () => {
    expect(
      entry(
        {
          stepId: '07c-ddev-reconcile',
          usesCli: false,
          cliInvocationCount: 0,
          output: null,
          endedAt: '2026-10-05T13:00:00Z',
        },
        [fixEvent()],
      ),
    ).toMatchObject({ tone: 'error', message: 'Another implementation pass was requested.' });
    expect(
      buildTaskHistory(
        [
          step({
            stepId: '07c-ddev-reconcile',
            usesCli: false,
            cliInvocationCount: 0,
            startedAt: '2026-10-05T12:45:00Z',
            endedAt: '2026-10-05T13:00:00Z',
          }),
        ],
        [fixEvent()],
      ),
    ).toEqual([]);
  });
  it('does not reprint human rejection diagnoses or degraded-result details', () => {
    expect(
      entry({}, [
        fixEvent({
          payload: { diagnosis: 'Long authoritative feedback. ' + 'More details. '.repeat(80) },
        }),
      ]).message,
    ).toBe('Another implementation pass was requested.');
    expect(
      entry({
        degradedNote:
          'Browser binaries are unavailable. ' + 'Long repair instructions. '.repeat(80),
        output: { testsPassed: true },
      }),
    ).toMatchObject({
      tone: 'warning',
      message: 'This step finished with incomplete checks or results.',
    });
  });
});

describe('projected output roles', () => {
  const moduleStep = {
    stepId: 'module.example.review',
    title: 'Extended review',
    output: {
      reviewed: true,
      blocking: false,
      peer: { verdict: 'APPROVE', findings: [] },
      security: { verdict: 'SECURE', findings: [] },
      extraLenses: [],
    },
  };
  it('admits an explicit review role and preserves physical identity and title', () => {
    expect(
      buildTaskHistory([step({ ...moduleStep, outputRoles: ['08c-code-review'] })])[0],
    ).toMatchObject({ id: 'implement-round-3', title: 'Extended review', round: 3 });
    expect(buildTaskHistory([step(moduleStep)])).toEqual([]);
  });
  it('retains CLI evidence, status, round, retry and actual event matching rules', () => {
    expect(
      buildTaskHistory([
        step({ ...moduleStep, outputRoles: ['08c-code-review'], cliInvocationCount: 0 }),
      ]),
    ).toEqual([]);
    expect(
      buildTaskHistory([
        step({ ...moduleStep, outputRoles: ['08c-code-review'], status: 'pending' }),
      ]),
    ).toEqual([]);
    const entries = buildTaskHistory(
      [
        step({
          ...moduleStep,
          outputRoles: ['08c-code-review'],
          startedAt: '2026-10-05T12:32:32Z',
        }),
      ],
      [fixEvent()],
    );
    expect(entries[0]).toMatchObject({
      tone: 'success',
      message: 'All reviewers approved; no issues found.',
    });
  });
});

describe('work already delivered by another task', () => {
  it('says nothing was implemented instead of claiming the change', () => {
    expect(
      entry({ round: 0, output: { source: 'claim_supplied', filesTouched: [] } }),
    ).toMatchObject({
      message:
        'The work was already delivered by a task this one waited for; nothing was implemented.',
      tone: 'neutral',
    });
  });
});
