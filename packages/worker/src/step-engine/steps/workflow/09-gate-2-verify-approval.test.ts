vi.mock('./_gate-attention.js', async (original) => ({
  ...(await original<typeof import('./_gate-attention.js')>()),
  loadGateAttention: vi.fn(async () => undefined),
}));
vi.mock('./_fix-attempts.js', async (original) => ({
  ...(await original<typeof import('./_fix-attempts.js')>()),
  loadAttempts: async () => [],
  loadAttemptPreview: (...args: unknown[]) => m.loadAttemptPreview(...args),
  recordAttempt: async () => {},
  finalizeAttempts: async () => {},
  withAttemptOwner: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
import { renderTesterTrace, TESTER_TRACE_MARKDOWN_BYTES } from './_tester-trace.js';
import { scanFences } from '@haive/shared/markdown-fences';
import { VERIFICATION_TREE_EVENT } from './_verification-stamps.js';
import { buildDataEdgePlan } from '@haive/shared/data-edge-plan';
import { dataPortNodes } from '@haive/shared/step-ports';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CODE_AUDIT_OUTPUT_CONTRACT, STEP_ROLES } from '@haive/shared/step-outputs';
import { rolePin, PRODUCER, AUDIT } from '../../../../test/step-role-fixtures.js';
import { noEvents } from '../../../../test/support/empty-select.js';
import type { DerivedRunPlanV2 } from '@haive/shared/modularity';
import { beforeEach, describe, it, expect, vi } from 'vitest';

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  // No ConfigService here, so the real read warns on every call and reads as off.
  readGateSignalMode: async () => 'off',
}));

type StepSelector = string | { role: string };
const selectorId = (step: StepSelector) => (typeof step === 'string' ? step : step.role);

const m = vi.hoisted(() => ({
  loadPreviousStepOutput: vi.fn(),
  loadAttemptPreview: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  getTaskEnvTemplate: vi.fn(),
  hasWorkspaceEntry: vi.fn(),
  resolveTaskBrowserView: vi.fn(),
  resolveScreenshotRoot: vi.fn(),
  loadTaskSimilarSites: vi.fn(),
  loadFixTestRecords: vi.fn(async () => []),
  loadUnactedInsights: vi.fn(),
  loadGateHouseRules: vi.fn(),
  changeFingerprint: vi.fn(),
  readChangedFiles: vi.fn(),
}));

vi.mock('../onboarding/_helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: async (
    db: unknown,
    task: string,
    step: string | { role: string },
    ...rest: unknown[]
  ) => {
    const row = await m.loadPreviousStepOutput(db, task, step, ...rest);
    return row && { stepId: selectorId(step), status: 'done', ...row };
  },
}));
vi.mock('../env-replicate/_shared.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: m.getTaskEnvTemplate,
}));
vi.mock('../../workspace-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace-probe.js')>()),
  hasWorkspaceEntry: m.hasWorkspaceEntry,
}));
vi.mock('../../../sandbox/_browser-access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../sandbox/_browser-access.js')>()),
  resolveTaskBrowserView: m.resolveTaskBrowserView,
}));
vi.mock('./_screenshots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_screenshots.js')>()),
  resolveScreenshotRoot: m.resolveScreenshotRoot,
  buildScreenshotManifest: async () => ({ count: 1, artifactPath: 'screenshots.json' }),
}));
vi.mock('./_fix-test-store.js', () => ({ loadFixTestRecords: m.loadFixTestRecords }));
vi.mock('./_similar-sites.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_similar-sites.js')>()),
  loadTaskSimilarSites: m.loadTaskSimilarSites,
}));
vi.mock('./_gate-insights.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_gate-insights.js')>()),
  loadUnactedInsights: m.loadUnactedInsights,
}));
vi.mock('./_gate-house-rules.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_gate-house-rules.js')>()),
  loadGateHouseRules: m.loadGateHouseRules,
}));
vi.mock('../../../orchestrator/house-rules-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../orchestrator/house-rules-dispatch.js')>()),
  changeFingerprint: m.changeFingerprint,
  readChangedFiles: m.readChangedFiles,
}));

import { INSIGHTS_AT_GATE } from './_gate-insights.js';
import { loadGateAttention } from './_gate-attention.js';
import { recurrenceTag } from './09-gate-2-verify-approval.js';
import { recurrenceKey } from './_review-findings.js';
import {
  gate2VerifyApprovalStep,
  boundedTesterNotes,
  TESTER_NOTES_LIMIT,
} from './09-gate-2-verify-approval.js';
import { adversarialQaReviewStep, formatQaFixDiagnosis } from './08d2-adversarial-qa-review.js';
import { buildGateDirectiveDiagnosis, excerptDiagnosis } from './_fix-loop.js';
import { browserVerifyStep } from './08a-browser-verify.js';
import { phase4ValidateStep } from './07b-phase-4-validate.js';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from '../_untrusted-repo.js';

describe('gate-2 restartLoop diagnosis', () => {
  it('threads captured runtime errors into the reject diagnosis', () => {
    const r = gate2VerifyApprovalStep.restartLoop!.evaluate({
      decision: 'reject',
      feedback: 'homepage looks broken',
      auditFindings: [],
      runtimeErrors: 'Browser console errors:\n- Uncaught TypeError: x is not a function',
    } as never);
    expect(r).not.toBeNull();
    expect(r!.diagnosis).toContain('homepage looks broken');
    expect(r!.diagnosis).toContain('Uncaught TypeError');
    expect(r!.diagnosis.toLowerCase()).toContain('reproduce');
  });

  it('does not restart on approve', () => {
    expect(
      gate2VerifyApprovalStep.restartLoop!.evaluate({
        decision: 'approve',
        feedback: '',
        auditFindings: [],
        runtimeErrors: '',
      } as never),
    ).toBeNull();
  });
});

describe('gate-2 status summary', () => {
  // A verification that actually RAN and passed. The base fixture used to leave all three
  // slots null, which is not "a clean run" but "nothing was checked" — the two now differ, so
  // every case below that is about some OTHER signal has to start from a real green run.
  const ranClean = { ran: true, passed: true, output: '' };
  const baseDetect = (overrides: Record<string, unknown>) =>
    ({
      verify: { test: ranClean, lint: ranClean, typecheck: ranClean },
      allPassed: true,
      validation: null,
      testManagement: null,
      browser: null,
      codeReview: null,
      codeAudit: null,
      adversarial: null,
      liveBrowser: null,
      runtimeSmoke: null,
      ...overrides,
    }) as never;

  const form = (detected: never) => gate2VerifyApprovalStep.form!({} as never, detected)!;
  const decisionDefault = (detected: never): string => {
    const field = form(detected).fields.find((f) => f.id === 'decision') as { default?: string };
    return field.default ?? '';
  };
  const rows = (detected: never) => form(detected).statusSummary ?? [];
  const row = (detected: never, label: string) => rows(detected).find((r) => r.label === label);

  it('shows sensitive-path attention without changing approval and accepts legacy absence', () => {
    const attention = {
      groups: [{ category: 'CI workflows', files: ['.github/workflows/ci.yml'] }],
      omitted: 0,
      incomplete: false,
    };
    const detected = baseDetect({ sensitivePaths: attention });
    expect(row(detected, 'Sensitive paths')?.body).toContain('.github/workflows/ci.yml');
    expect(rows(detected).filter((r) => r.label === 'Sensitive paths')).toHaveLength(1);
    expect(decisionDefault(detected)).toBe('approve');
    expect(row(baseDetect({}), 'Sensitive paths')).toBeUndefined();
  });

  const failSmoke = (httpStatus: number | null) => ({
    ran: true,
    passed: false,
    httpStatus,
    url: 'https://app.ddev.site',
    errorExcerpt: '<html><body>installer</body></html>',
  });
  const mcpPass = {
    method: 'mcp',
    passed: true,
    failures: [],
    visualVerdict: null,
    checklistMarkdown: null,
    skipped: false,
  };

  it('shows incomplete runtime verification without claiming the app failed or screenshots are missing', () => {
    const d = baseDetect({
      browser: { ...mcpPass, passed: false, verificationIncomplete: true },
    });
    const check = row(d, 'Browser testing');
    expect(decisionDefault(d)).toBe('reject');
    expect(check?.body).toContain('NOT VERIFIED');
    expect(check?.body).not.toMatch(/FAIL|no screenshots/);
  });

  const cleanReview = {
    peerVerdict: 'APPROVE',
    securityVerdict: 'SECURE',
    blocking: false,
    reviewIncomplete: false,
    peerFindings: [],
    securityFindings: [],
    lensFindings: [],
    positives: [],
  };

  it('does not report an incomplete review as OK, and does not default to approve', () => {
    // Regression: an unreadable reviewer is non-blocking (the reviewer failed, not the
    // code), which made codeReviewOk true -- so the row rendered pass/OK, collapsed its
    // own "review did not complete" finding, and the gate defaulted to approve.
    const d = baseDetect({
      codeReview: {
        ...cleanReview,
        peerVerdict: 'DISCUSS',
        reviewIncomplete: true,
        peerFindings: ['[medium]  Peer review output was unparseable'],
      },
    });
    const r = row(d, 'Code review');
    expect(r?.status).toBe('warn');
    expect(r?.statusLabel).toBe('INCOMPLETE');
    expect(r?.defaultOpen).toBe(true);
    expect(decisionDefault(d)).toBe('reject');
  });

  it('does not default to approve past a failed database restore', () => {
    const failed = {
      available: false,
      appUrl: null,
      reason: 'restore failed',
      restoreFailed: true,
    };
    expect(decisionDefault(baseDetect({ liveBrowser: failed }))).toBe('reject');
    // The same unavailable browser without a failed restore keeps the existing default.
    const { restoreFailed: _drop, ...plain } = failed;
    expect(decisionDefault(baseDetect({ liveBrowser: plain }))).toBe('approve');
  });

  it('still reports a complete, clean review as OK and defaults to approve', () => {
    const d = baseDetect({ codeReview: cleanReview });
    expect(row(d, 'Code review')?.status).toBe('pass');
    expect(row(d, 'Code review')?.statusLabel).toBe('OK');
    expect(decisionDefault(d)).toBe('approve');
  });

  it('keeps upstream observations visible for a decision without labelling them automatic blockers', () => {
    const d = baseDetect({
      codeReview: {
        ...cleanReview,
        advisoryVerdict: true,
        upstreamObservations: true,
        securityFindings: [
          '[upstream dependency — user decision] [medium] web/modules/contrib/foo/a.php upstream observation',
        ],
      },
    });
    expect(row(d, 'Code review')?.status).toBe('warn');
    expect(row(d, 'Code review')?.body).toContain('upstream dependency — user decision');
    expect(row(d, 'Code review')?.statusLabel).toBe('UPSTREAM');
    expect(row(d, 'Code review')?.detail).toContain('no upstream repair was assigned');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('requires a decision for findings with unknown ownership', () => {
    const unknown = baseDetect({
      codeReview: {
        ...cleanReview,
        advisoryVerdict: true,
        upstreamObservations: true,
        unknownOwnership: true,
        peerFindings: ['[ownership unknown — user decision] [critical] unlocated complaint'],
      },
    });
    expect(row(unknown, 'Code review')?.statusLabel).toBe('UNCLASSIFIED');
    expect(row(unknown, 'Code review')?.detail).toContain('not assigned for automatic repair');
    expect(decisionDefault(unknown)).toBe('reject');
  });

  it('a blocking review still outranks incomplete', () => {
    const d = baseDetect({
      codeReview: { ...cleanReview, blocking: true, reviewIncomplete: true },
    });
    expect(row(d, 'Code review')?.statusLabel).toBe('BLOCKING');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('does not report a partially-covered review as OK, and does not default to approve', () => {
    // The reviewers approved everything they were handed -- but the changed-file list was
    // capped, so they never saw 50 of the 150 changed files. A clean verdict over code
    // nobody read is exactly what this row must not render.
    const d = baseDetect({
      codeReview: { ...cleanReview, coverage: { listed: 100, total: 150, truncated: true } },
    });
    const r = row(d, 'Code review');
    expect(r?.status).toBe('warn');
    expect(r?.statusLabel).toBe('PARTIAL');
    expect(r?.detail).toContain('only 100 of 150 changed files');
    expect(r?.body).toContain('## Coverage');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('reports a review that covered the whole change as OK', () => {
    const d = baseDetect({
      codeReview: { ...cleanReview, coverage: { listed: 12, total: 12, truncated: false } },
    });
    expect(row(d, 'Code review')?.statusLabel).toBe('OK');
    expect(row(d, 'Code review')?.detail).not.toContain('changed files were given');
    expect(decisionDefault(d)).toBe('approve');
  });

  it('an unreadable reviewer still outranks a partial one in the label', () => {
    const d = baseDetect({
      codeReview: {
        ...cleanReview,
        reviewIncomplete: true,
        coverage: { listed: 100, total: 150, truncated: true },
      },
    });
    // Both are true; INCOMPLETE names the more serious of the two, and the coverage line
    // is appended to the detail rather than lost.
    expect(row(d, 'Code review')?.statusLabel).toBe('INCOMPLETE');
    expect(row(d, 'Code review')?.detail).toContain('only 100 of 150 changed files');
  });

  it('renders the broad audit row for a partial audit that found nothing', () => {
    // "No findings" over an unseen remainder is the claim worth disclosing, so the row
    // appears even with an empty findings list -- it never gates, the disclosure is the point.
    const d = baseDetect({
      codeAudit: { findings: [], coverage: { listed: 100, total: 150, truncated: true } },
    });
    const r = row(d, 'Code audit (broad)');
    expect(r?.statusLabel).toBe('PARTIAL');
    expect(r?.status).toBe('info');
    expect(r?.detail).toContain('only 100 of 150 changed files');
    // Advisory by design: a report-only step must not flip the gate.
    expect(decisionDefault(d)).toBe('approve');
  });

  it('keeps the coverage gap visible in the detail of an incomplete broad audit', () => {
    const d = baseDetect({
      codeAudit: {
        incomplete: true,
        findings: [],
        coverage: { listed: 100, total: 150, truncated: true },
      },
    });
    const audit = row(d, 'Code audit (broad)');
    expect(audit?.statusLabel).toBe('INCOMPLETE');
    expect(audit?.detail).toContain('only 100 of 150 changed files');
  });

  it('still renders no audit row when the audit was complete and clean', () => {
    const d = baseDetect({
      codeAudit: { findings: [], coverage: { listed: 12, total: 12, truncated: false } },
    });
    expect(row(d, 'Code audit (broad)')).toBeUndefined();
  });

  const cleanQa = {
    level: 'poc',
    blocking: false,
    counts: { critical: 0, high: 0, total: 0 },
    findings: [],
    incomplete: false,
  };

  it('does not report an incomplete adversarial QA as OK, and does not default to approve', () => {
    // Same regression as the code-review row above: an adversary that died is non-blocking,
    // which made adversarialOk true — so a half-probed attack surface rendered CLEAN.
    const d = baseDetect({ adversarial: { ...cleanQa, incomplete: true } });
    const r = row(d, 'Adversarial QA (poc)');
    expect(r?.status).toBe('warn');
    expect(r?.statusLabel).toBe('INCOMPLETE');
    expect(r?.defaultOpen).toBe(true);
    expect(decisionDefault(d)).toBe('reject');
  });

  it('INCOMPLETE outranks the finding count on a partial roster', () => {
    const d = baseDetect({
      adversarial: {
        ...cleanQa,
        incomplete: true,
        counts: { critical: 0, high: 0, total: 3 },
        findings: ['[medium] qa-gap  agent died'],
      },
    });
    expect(row(d, 'Adversarial QA (poc)')?.statusLabel).toBe('INCOMPLETE');
  });

  it('still reports a complete, clean adversarial QA as CLEAN and defaults to approve', () => {
    const d = baseDetect({ adversarial: cleanQa });
    expect(row(d, 'Adversarial QA (poc)')?.status).toBe('pass');
    expect(row(d, 'Adversarial QA (poc)')?.statusLabel).toBe('CLEAN');
    expect(decisionDefault(d)).toBe('approve');
  });

  it('does not report a partially-covered adversarial QA as CLEAN', () => {
    const d = baseDetect({
      adversarial: { ...cleanQa, coverage: { listed: 100, total: 150, truncated: true } },
    });
    const r = row(d, 'Adversarial QA (poc)');
    expect(r?.status).toBe('warn');
    expect(r?.statusLabel).toBe('PARTIAL');
    expect(r?.detail).toContain('only 100 of 150 changed files');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('a blocking adversarial QA still outranks incomplete', () => {
    const d = baseDetect({ adversarial: { ...cleanQa, blocking: true, incomplete: true } });
    expect(row(d, 'Adversarial QA (poc)')?.statusLabel).toBe('BLOCKING');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('hides skipped verify checks and shows ran ones with PASS/FAIL', () => {
    const d = baseDetect({
      verify: {
        test: { ran: true, passed: false, output: 'boom' },
        lint: { ran: false, passed: false, output: 'skipped' },
        typecheck: { ran: true, passed: true, output: '' },
      },
    });
    const labels = rows(d).map((r) => r.label);
    expect(labels).toContain('Tests');
    expect(labels).toContain('Typecheck');
    expect(labels).not.toContain('Lint'); // ran:false → omitted, not a contradictory FAIL
    expect(row(d, 'Tests')?.status).toBe('fail');
    expect(row(d, 'Typecheck')?.status).toBe('pass');
    expect(form(d).description ?? '').not.toContain('All verification checks passed');
  });

  // A skipped check is not a failure, so it still gets no pass/fail row — but with all three
  // skipped, omission alone left an empty table beside an `allPassed` that is true only
  // because nothing ran, and the gate pre-selected Approve on that.
  const allSkipped = {
    test: { ran: false, passed: false, output: 'skipped' },
    lint: { ran: false, passed: false, output: 'skipped' },
    typecheck: { ran: false, passed: false, output: 'skipped' },
  };

  it('states that nothing was verified instead of emitting an empty table', () => {
    const d = baseDetect({ verify: allSkipped });
    expect(rows(d).map((r) => r.label)).toEqual(['Tests / lint / typecheck']);
    const r = row(d, 'Tests / lint / typecheck');
    expect(r?.status).toBe('warn');
    expect(r?.statusLabel).toBe('NOT RUN');
    expect(r?.defaultOpen).toBe(true);
    expect(r?.body).toContain('subdirectory');
  });

  it('keeps the exact NOT RUN body, with the Tooling page hint, when no config was declined', () => {
    const r = row(baseDetect({ verify: allSkipped }), 'Tests / lint / typecheck');
    expect(r?.body).toBe(
      "08-phase-5-verify detected no runner it could execute, or none was selected. Only the workspace ROOT is searched for a package.json / composer.json script or a phpunit / pytest / phpcs / phpstan config, so a project whose tooling lives in a subdirectory reports none. Declare commands on the repository's Tooling page. Nothing here says the code is correct.",
    );
    expect(r?.detail).toBe('no check was executed — this is not a passing verification');
  });

  it('names what was searched and the configs it declined in the NOT RUN row', () => {
    const d = baseDetect({
      verify: allSkipped,
      declinedConfigs: ['core/phpcs.xml.dist (Drupal core)', 'core/package.json (Drupal core)'],
    });
    const r = row(d, 'Tests / lint / typecheck');
    expect(r?.body).toContain('the repository root');
    expect(r?.body).toContain(
      '`core/phpcs.xml.dist (Drupal core)`, `core/package.json (Drupal core)`',
    );
    expect(r?.body).toContain("only the project's own root tooling");
  });

  describe('commands the repository declared or turned off', () => {
    const lintRan = { ...allSkipped, lint: { ran: true, passed: true, output: '' } };

    it('labels a declared slot as declared', () => {
      const d = baseDetect({ verify: lintRan, declaredSlots: ['lint'] });
      expect(rows(d).map((r) => r.label)).toEqual(['Lint (declared)']);
    });

    it('shows a turned-off slot as its own row, apart from the no-runner wording', () => {
      const d = baseDetect({ verify: lintRan, offSlots: ['test'] });
      expect(row(d, 'Tests')).toEqual({
        label: 'Tests',
        status: 'warn',
        statusLabel: 'TURNED OFF',
        detail: 'turned off for this repository',
      });
      expect(rows(d).map((r) => r.label)).toEqual(['Tests', 'Lint']);
    });

    it('adds the Tooling page hint to the NOT RUN body whether or not the repository declared something', () => {
      const plain = row(baseDetect({ verify: allSkipped }), 'Tests / lint / typecheck');
      expect(plain?.body).toContain('Tooling page');
      const off = row(
        baseDetect({ verify: allSkipped, offSlots: ['test', 'lint', 'typecheck'] }),
        'Tests / lint / typecheck',
      );
      expect(off?.body).toBe(
        "08-phase-5-verify detected no runner it could execute, or none was selected. Only the workspace ROOT is searched for a package.json / composer.json script or a phpunit / pytest / phpcs / phpstan config, so a project whose tooling lives in a subdirectory reports none. Declare commands on the repository's Tooling page. Nothing here says the code is correct.",
      );
    });

    it('renders exactly as before for a payload without the new fields', () => {
      expect(rows(baseDetect({ verify: lintRan, declaredSlots: [], offSlots: [] }))).toEqual(
        rows(baseDetect({ verify: lintRan })),
      );
    });
  });

  describe('configs declined below the root, when some check ran', () => {
    const declinedConfigs = ['sub/phpunit.xml'];
    const lintRan = { ...allSkipped, lint: { ran: true, passed: true, output: '' } };

    it('adds a warn row naming them when a slot had no runner', () => {
      const d = baseDetect({ verify: lintRan, declinedConfigs, slotWithoutRunner: true });
      const r = row(d, 'Tooling below the root');
      expect(r?.status).toBe('warn');
      expect(r?.body).toContain('sub/phpunit.xml');
      expect(r?.body).toContain('the repository root');
      expect(r?.body).toContain("Declare commands on the repository's Tooling page.");
      expect(row(d, 'Tests / lint / typecheck')).toBeUndefined();
      expect(decisionDefault(d)).toBe('approve');
    });

    it('adds no row when every slot had a runner', () => {
      const d = baseDetect({ verify: lintRan, declinedConfigs });
      expect(row(d, 'Tooling below the root')).toBeUndefined();
    });

    it('renders the rows exactly as before when no config was declined', () => {
      const plain = baseDetect({ verify: lintRan });
      expect(rows(baseDetect({ verify: lintRan, slotWithoutRunner: true }))).toEqual(rows(plain));
      expect(rows(plain).map((r) => r.label)).toEqual(['Lint']);
    });
  });

  it('does not default to approve when nothing was verified', () => {
    expect(decisionDefault(baseDetect({ verify: allSkipped }))).toBe('reject');
    // Absent slots entirely — an 08 payload that recorded no verify block at all.
    expect(
      decisionDefault(baseDetect({ verify: { test: null, lint: null, typecheck: null } })),
    ).toBe('reject');
  });

  it('says nothing about "not run" once any one check ran', () => {
    const d = baseDetect({
      verify: { ...allSkipped, lint: { ran: true, passed: true, output: '' } },
    });
    expect(row(d, 'Tests / lint / typecheck')).toBeUndefined();
    expect(row(d, 'Lint')?.status).toBe('pass');
    expect(decisionDefault(d)).toBe('approve');
  });

  // A check that RAN and failed is a failure, not an absence — it must keep its own red row
  // and must not also be reported as "not run".
  it('keeps a real failure as a failure', () => {
    const d = baseDetect({
      verify: { ...allSkipped, test: { ran: true, passed: false, output: '1 failing' } },
      allPassed: false,
    });
    expect(row(d, 'Tests / lint / typecheck')).toBeUndefined();
    expect(row(d, 'Tests')?.status).toBe('fail');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('keeps check output that holds a fence of its own inside one code block', () => {
    const output = 'FAIL\n```\n![x](https://img.example/p.png)\n```';
    const d = baseDetect({
      verify: { ...allSkipped, test: { ran: true, passed: false, output } },
      allPassed: false,
    });
    expect(row(d, 'Tests')?.body).toBe(['````', output, '````'].join('\n'));
  });

  // A pass that left pre-existing violations is still a pass, but a bare green row would hide them.
  describe('a lint verdict limited to the lines the change wrote', () => {
    const withLint = (lint: Record<string, unknown>) =>
      baseDetect({ verify: { test: ranClean, lint, typecheck: ranClean } });
    const LEFT = '35 pre-existing violation(s) elsewhere predate this change — not blocking.';

    it('renders a pass that left pre-existing violations as a warning row, not a bare pass', () => {
      const d = withLint({
        ran: true,
        passed: true,
        output: LEFT,
        scope: { blocking: 0, preExisting: 35 },
      });

      expect(row(d, 'Lint')).toEqual({
        label: 'Lint',
        status: 'warn',
        statusLabel: 'PRE-EXISTING',
        detail: '35 pre-existing violation(s) elsewhere, none on lines this change wrote',
      });
      expect(row(d, 'Tests')?.status).toBe('pass');
    });

    it('still defaults the gate to approve, since nothing the change wrote is wrong', () => {
      const d = withLint({
        ran: true,
        passed: true,
        output: LEFT,
        scope: { blocking: 0, preExisting: 35 },
      });

      expect(decisionDefault(d)).toBe('approve');
    });

    it('renders a pass with nothing left over as a plain pass', () => {
      const d = withLint({
        ran: true,
        passed: true,
        output: '',
        scope: { blocking: 0, preExisting: 0 },
      });

      expect(row(d, 'Lint')).toEqual({ label: 'Lint', status: 'pass' });
    });

    it('renders a failure as a failure whatever its scope, with the list as its body', () => {
      const output =
        'src/a.php:11: [ERROR] m (S.A)\n3 pre-existing violation(s) elsewhere predate this change — do not edit code to clear them.';
      const d = withLint({
        ran: true,
        passed: false,
        output,
        scope: { blocking: 1, preExisting: 3 },
      });

      expect(row(d, 'Lint')).toEqual({
        label: 'Lint',
        status: 'fail',
        body: ['```', output, '```'].join('\n'),
        defaultOpen: false,
      });
    });

    it('shows the note of a verdict that could not be limited beside a failure', () => {
      const d = withLint({
        ran: true,
        passed: false,
        output: 'raw report',
        note: 'lint verdict unscoped: phpcs wrote no report',
      });

      expect(row(d, 'Lint')).toMatchObject({
        status: 'fail',
        detail: 'lint verdict unscoped: phpcs wrote no report',
      });
    });

    it('renders a payload without a scope or a note exactly as before', () => {
      expect(row(withLint({ ran: true, passed: true, output: '' }), 'Lint')).toEqual({
        label: 'Lint',
        status: 'pass',
      });
      expect(row(withLint({ ran: true, passed: false, output: 'boom' }), 'Lint')).toEqual({
        label: 'Lint',
        status: 'fail',
        body: ['```', 'boom', '```'].join('\n'),
        defaultOpen: false,
      });
    });
  });

  describe('a check that was selected but could not run', () => {
    const NOT_FOUND = 'vendor/bin/phpcs not found — lint not run';
    const ENV_STOPPED = 'test run stopped by its environment, not a test failure';
    const withSlots = (slots: Record<string, unknown>) =>
      baseDetect({ verify: { test: ranClean, lint: ranClean, typecheck: ranClean, ...slots } });
    const phpcsMissing = { ran: false, passed: false, output: NOT_FOUND, note: NOT_FOUND };

    it('shows a NOT RUN warning carrying the note', () => {
      const d = withSlots({ lint: phpcsMissing });

      expect(row(d, 'Lint')).toMatchObject({
        status: 'warn',
        statusLabel: 'NOT RUN',
        detail: NOT_FOUND,
      });
      expect(row(d, 'Lint')).not.toHaveProperty('body');
      expect(rows(d).map((r) => r.label)).toEqual(['Tests', 'Lint', 'Typecheck']);
    });

    it('does not default to approve while another check ran and passed', () => {
      expect(decisionDefault(withSlots({ lint: phpcsMissing }))).toBe('reject');
    });

    it('keeps what the check printed, collapsed the way a failing row keeps it', () => {
      const output = "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright";
      const d = withSlots({ test: { ran: false, passed: false, output, note: ENV_STOPPED } });

      expect(row(d, 'Tests')).toEqual({
        label: 'Tests',
        status: 'warn',
        statusLabel: 'NOT RUN',
        detail: ENV_STOPPED,
        body: ['```', output, '```'].join('\n'),
        defaultOpen: false,
      });
      expect(row(d, 'Lint')).toEqual({ label: 'Lint', status: 'pass' });
      expect(decisionDefault(d)).toBe('reject');
    });

    it('gives a check that printed nothing no body', () => {
      const note = 'DDEV runner unavailable — typecheck not run';
      const d = withSlots({ typecheck: { ran: false, passed: false, output: '', note } });

      expect(row(d, 'Typecheck')).toEqual({
        label: 'Typecheck',
        status: 'warn',
        statusLabel: 'NOT RUN',
        detail: note,
      });
    });

    it('still omits a check nobody selected, which carries no note, and defaults to approve', () => {
      const d = withSlots({ lint: { ran: false, passed: false, output: 'skipped' } });

      expect(rows(d).map((r) => r.label)).toEqual(['Tests', 'Typecheck']);
      expect(decisionDefault(d)).toBe('approve');
    });

    it('keeps the all-three row for the case where nothing ran', () => {
      const d = withSlots({
        test: { ran: false, passed: false, output: '', note: ENV_STOPPED },
        lint: phpcsMissing,
        typecheck: { ran: false, passed: false, output: 'skipped' },
      });

      expect(rows(d).map((r) => r.label)).toEqual(['Tests', 'Lint', 'Tests / lint / typecheck']);
      expect(decisionDefault(d)).toBe('reject');
    });
  });

  describe('tests 08b wrote that did not run', () => {
    it('shows a NOT RUN warning and does not default to approve', () => {
      const line =
        'Test management (manage): created 1, updated 0, deleted 0; related tests NOT RUN (see step 08b for why)';
      const d = baseDetect({ testManagement: { line, testsPassed: null, notRun: true } });

      expect(row(d, 'Test management')).toEqual({
        label: 'Test management',
        status: 'warn',
        statusLabel: 'NOT RUN',
        detail: 'created 1, updated 0, deleted 0; related tests NOT RUN (see step 08b for why)',
      });
      expect(decisionDefault(d)).toBe('reject');
    });

    it('keeps an INFO row and the approve default when 08b wrote no test', () => {
      const d = baseDetect({
        testManagement: {
          line: 'Test management (skip): created 0, updated 0, deleted 0; tests not run',
          testsPassed: null,
        },
      });

      expect(row(d, 'Test management')).toMatchObject({ status: 'info', statusLabel: 'INFO' });
      expect(decisionDefault(d)).toBe('approve');
    });
  });

  describe('a second lint runner', () => {
    const phpLintRan = { ran: true, passed: true, output: '' };
    const withPhpLint = (phpLint: Record<string, unknown>) =>
      baseDetect({ verify: { test: ranClean, lint: ranClean, typecheck: ranClean, phpLint } });

    it('adds nothing for an output stored without one', () => {
      expect(rows(baseDetect({})).map((r) => r.label)).toEqual(['Tests', 'Lint', 'Typecheck']);
    });

    it('shows a PHP lint row, and a failure there fails the gate', () => {
      const d = withPhpLint({ ran: true, passed: false, output: 'src/a.php:3' });

      expect(rows(d).map((r) => r.label)).toEqual(['Tests', 'Lint', 'PHP lint', 'Typecheck']);
      expect(row(d, 'PHP lint')?.status).toBe('fail');
      expect(decisionDefault(withPhpLint(phpLintRan))).toBe('approve');
    });

    it('does not pre-select Approve when it was selected but could not run', () => {
      const note = 'vendor/bin/phpcs not found — lint not run';
      const d = withPhpLint({ ran: false, passed: false, output: note, note });

      expect(row(d, 'PHP lint')).toMatchObject({ status: 'warn', statusLabel: 'NOT RUN' });
      expect(decisionDefault(d)).toBe('reject');
    });

    it('counts as a check that ran', () => {
      const d = baseDetect({ verify: { ...allSkipped, phpLint: phpLintRan } });

      expect(row(d, 'Tests / lint / typecheck')).toBeUndefined();
      expect(decisionDefault(d)).toBe('approve');
    });
  });

  it.each([null, mcpPass])(
    'keeps an unknown launch out of Approve and Reject evidence (case %#)',
    async (browser) => {
      const d = baseDetect({
        browser,
        runtimeSmoke: {
          ran: true,
          passed: null,
          httpStatus: null,
          url: null,
          errorExcerpt: 'Runtime not verified.',
        },
      });
      const smoke = row(d, 'Runtime smoke');
      expect.soft(decisionDefault(d)).toBe('reject');
      expect
        .soft(smoke)
        .toMatchObject({ status: 'warn', statusLabel: 'UNSURE', defaultOpen: true });
      expect.soft(smoke?.detail).toMatch(/not verified/i);
      expect.soft(smoke?.body).not.toMatch(/HTTP null|4xx|did not respond|response excerpt/i);
      const out = await gate2VerifyApprovalStep.apply(
        { logger: { info: vi.fn(), warn: vi.fn() } } as never,
        {
          detected: d,
          formValues: { decision: 'reject' },
        } as never,
      );
      expect(out.runtimeErrors).toBe('');
    },
  );

  it('rejects a saved zero status even if an older smoke marked it passed', () => {
    const d = baseDetect({ runtimeSmoke: { ...failSmoke(0), passed: true } });
    expect(decisionDefault(d)).toBe('reject');
    expect(row(d, 'Runtime smoke')?.detail).toContain('did not respond');
  });

  it('a standalone smoke failure defaults the gate to reject', () => {
    const d = baseDetect({ runtimeSmoke: failSmoke(null) });
    expect(decisionDefault(d)).toBe('reject');
    expect(row(d, 'Runtime smoke')?.status).toBe('fail');
    expect(row(d, 'Runtime smoke')?.statusLabel).toBe('FAIL');
    expect(row(d, 'Runtime smoke')?.detail).toContain('did not respond');
  });

  it.each([400, 401, 403, 404, 429, 499])(
    'renders HTTP %i as UNSURE with its evidence',
    (status) => {
      const d = baseDetect({ runtimeSmoke: { ...failSmoke(status), passed: null } });
      expect(row(d, 'Runtime smoke')).toMatchObject({
        status: 'warn',
        statusLabel: 'UNSURE',
        detail: `HTTP ${status} — runtime health could not be verified`,
        defaultOpen: true,
      });
      expect(row(d, 'Runtime smoke')?.body).toContain('login or access wall');
      expect(row(d, 'Runtime smoke')?.body).toContain('<html><body>installer</body></html>');
      expect(row(d, 'Runtime smoke')?.body).not.toContain('body contains a runtime-error');
      expect(decisionDefault(d)).toBe('reject');
    },
  );

  it('reclassifies a saved 403 pass without rebuilding the detect payload', () => {
    const d = baseDetect({ runtimeSmoke: { ...failSmoke(403), passed: true } });
    expect(row(d, 'Runtime smoke')?.statusLabel).toBe('UNSURE');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('keeps a 4xx with a detected runtime error as FAIL', () => {
    const d = baseDetect({
      runtimeSmoke: { ...failSmoke(403), errorExcerpt: 'Fatal error: SQLSTATE' },
    });
    expect(row(d, 'Runtime smoke')?.status).toBe('fail');
    expect(decisionDefault(d)).toBe('reject');
  });

  it('keeps UNSURE visible when an authoritative browser pass allows approval', () => {
    const d = baseDetect({
      runtimeSmoke: { ...failSmoke(403), passed: null },
      browser: mcpPass,
    });
    expect(row(d, 'Runtime smoke')).toMatchObject({ status: 'warn', statusLabel: 'UNSURE' });
    expect(row(d, 'Runtime smoke')?.body).toContain('Browser testing already passed');
    expect(decisionDefault(d)).toBe('approve');
  });

  it.each([
    { ...mcpPass, method: 'manual' },
    { ...mcpPass, verificationIncomplete: true },
    { ...mcpPass, skipped: true },
    { ...mcpPass, passed: false },
  ])('does not let an unverified browser result override UNSURE: %j', (browser) => {
    expect(
      decisionDefault(
        baseDetect({
          runtimeSmoke: { ...failSmoke(403), passed: null },
          browser,
        }),
      ),
    ).toBe('reject');
  });

  it('marks a body-error 200 distinctly from a no-response failure', () => {
    const d = baseDetect({ runtimeSmoke: failSmoke(200) });
    expect(row(d, 'Runtime smoke')?.detail).toContain('responded HTTP 200');
  });

  it('demotes the smoke to advisory when a real-browser test passed (default stays approve)', () => {
    const d = baseDetect({ runtimeSmoke: failSmoke(null), browser: mcpPass });
    expect(decisionDefault(d)).toBe('approve');
    expect(row(d, 'Runtime smoke')?.status).toBe('warn');
    expect(row(d, 'Runtime smoke')?.statusLabel).toBe('ADVISORY');
    expect(row(d, 'Browser testing')?.status).toBe('pass');
  });

  it('keeps the smoke a hard fail when a manual checklist is the only browser signal', () => {
    const d = baseDetect({
      runtimeSmoke: failSmoke(null),
      browser: {
        method: 'manual',
        passed: true,
        failures: [],
        visualVerdict: null,
        checklistMarkdown: '# checklist',
        skipped: false,
      },
    });
    expect(decisionDefault(d)).toBe('reject');
    expect(row(d, 'Runtime smoke')?.status).toBe('fail');
  });
});

describe('gate-2 similar sites', () => {
  const ran = { ran: true, passed: true, output: '' };
  const base = {
    verify: { test: ran, lint: ran, typecheck: ran },
    allPassed: true,
    validation: null,
    testManagement: null,
    browser: null,
    codeReview: null,
    codeAudit: null,
    adversarial: null,
    liveBrowser: null,
    runtimeSmoke: { ran: true, passed: true, httpStatus: 200, url: 'u', errorExcerpt: '' },
  };
  const form = (detected: unknown) =>
    gate2VerifyApprovalStep.form!({} as never, detected as never)!;

  it('P1: flagged spec-requested edits add one informational row without changing approval', () => {
    const plain = form(base);
    const flagged = form({
      ...base,
      tamperHistory: {
        version: 1,
        omittedPasses: 0,
        omittedFlags: 0,
        records: [
          {
            invocationId: 'run',
            stepId: '07-phase-2-implement',
            pass: 0,
            round: 0,
            state: 'scanned',
            flags: [{ file: 'tests/a.test.ts', line: 2, class: 'skip-focus', api: 'test.skip' }],
            omitted: 0,
            wouldRequireAcceptance: true,
          },
        ],
      },
    });
    expect(
      flagged.statusSummary?.filter((r) => r.label === 'Check tamper observation'),
    ).toHaveLength(1);
    expect(
      flagged.statusSummary?.find((r) => r.label === 'Check tamper observation'),
    ).toMatchObject({ status: 'info', statusLabel: 'OBSERVE' });
    expect(flagged.fields).toEqual(plain.fields);
    expect(flagged.submitLabel).toBe(plain.submitLabel);
  });

  it('loads a seeded journal during prepareForm and renders its observation row', async () => {
    m.loadAttemptPreview.mockResolvedValueOnce([
      {
        version: 1,
        key: '07:1',
        round: 1,
        state: 'stated',
        rootCauseId: 'R1',
        rootCause: 'cache',
        change: 'Clear cached data',
        targets: [],
      },
    ]);
    const detected = { ...base };
    await gate2VerifyApprovalStep.prepareForm!(
      {
        taskId: 'task',
        db: { transaction: async (fn: (tx: unknown) => unknown) => fn({}) },
      } as never,
      detected as never,
    );
    expect(form(detected).statusSummary).toContainEqual(
      expect.objectContaining({
        label: 'Fix attempts',
        body: expect.stringContaining('Clear cached data'),
      }),
    );
  });

  it('omits attempts when preview fails inside the real observation guard', async () => {
    m.loadAttemptPreview.mockRejectedValueOnce(new Error('preview unavailable'));
    const detected = { ...base };
    await expect(
      gate2VerifyApprovalStep.prepareForm!(
        {
          taskId: 'task',
          db: { transaction: async (fn: (tx: unknown) => unknown) => fn({}) },
        } as never,
        detected as never,
      ),
    ).resolves.toBeUndefined();
    expect(form(detected).statusSummary?.some((r) => r.label === 'Fix attempts')).toBe(false);
    expect(m.loadAttemptPreview).toHaveBeenCalled();
  });

  it('loads repair patches while preparing the form, keeping detect metadata patch-free', async () => {
    const detected = {
      ...base,
      fixTestRecords: [
        {
          invocationId: 'run',
          stepId: '08b-test-management',
          round: 2,
          pass: 1,
          beforeEventId: 'event',
          state: 'captured',
          changes: [{ path: 'tests/a.test.ts', kind: 'modified', patch: '-old\n+new' }],
        },
      ],
    };
    m.loadFixTestRecords.mockResolvedValueOnce(detected.fixTestRecords as never);
    await gate2VerifyApprovalStep.prepareForm!(
      {
        taskId: 'task',
        db: { transaction: async (fn: (tx: unknown) => unknown) => fn({}) },
      } as never,
      detected as never,
    );
    expect(JSON.stringify(detected)).not.toContain('-old');
    const rows = form(detected).statusSummary ?? [];
    expect(rows.find((r) => r.label === 'Test edits during writing passes')?.body).toContain(
      '-old\n+new',
    );
  });

  it('lists them in the last row, with the way to act on them', () => {
    const rows =
      form({
        ...base,
        similarSites: [{ path: 'b.ts', reason: 'same', source: 'implementation round 0' }],
        similarSitesOmitted: 0,
      }).statusSummary ?? [];
    const last = rows[rows.length - 1]!;
    expect(last.label).toBe('Similar code elsewhere — not changed');
    expect(last.status).toBe('info');
    expect(last.body).toContain('reject with feedback that names it');
    expect(last.body).toContain('- `b.ts` — same (from implementation round 0)');
  });

  it('renders a payload persisted before the field existed exactly as before', () => {
    const before = form(base);
    expect((before.statusSummary ?? []).some((r) => r.label.startsWith('Similar code'))).toBe(
      false,
    );
    expect(form({ ...base, similarSites: [], similarSitesOmitted: 0 })).toEqual(before);
  });

  it('never moves the decision default', () => {
    const decision = (d: unknown) =>
      (form(d).fields.find((f) => f.id === 'decision') as { default?: string }).default;
    const withSites = {
      ...base,
      similarSites: [{ path: 'b.ts', reason: '', source: 'implementation round 0' }],
    };
    expect(decision(base)).toBe('approve');
    expect(decision(withSites)).toBe('approve');
  });
});

describe('gate-2 out-of-scope insights', () => {
  const ran = { ran: true, passed: true, output: '' };
  const base = {
    verify: { test: ran, lint: ran, typecheck: ran },
    allPassed: true,
    validation: null,
    testManagement: null,
    browser: null,
    codeReview: null,
    codeAudit: null,
    adversarial: null,
    liveBrowser: null,
    runtimeSmoke: { ran: true, passed: true, httpStatus: 200, url: 'u', errorExcerpt: '' },
  };
  const insight = {
    id: 'i-1',
    sourceStep: '08c-code-review',
    title: 'Cache lookup',
    location: 'x.ts:1',
    description: 'hot path',
  };
  const form = (detected: unknown) =>
    gate2VerifyApprovalStep.form!({} as never, detected as never)!;

  it('lists them after the similar-sites row, with the way to act on them', () => {
    const rows =
      form({
        ...base,
        similarSites: [{ path: 'b.ts', reason: 'same', source: 'implementation round 0' }],
        outOfScopeInsights: [insight],
        outOfScopeInsightsOmitted: 0,
      }).statusSummary ?? [];
    expect(rows[rows.length - 2]!.label).toBe('Similar code elsewhere — not changed');
    const last = rows[rows.length - 1]!;
    expect(last.label).toBe('Out-of-scope findings — not acted on');
    expect(last.body).toContain('reject with feedback that names it');
    expect(last.body).toContain('- Cache lookup (`x.ts:1`) — hot path (from 08c-code-review)');
  });

  it('renders a payload persisted before the field existed exactly as before', () => {
    const before = form(base);
    expect((before.statusSummary ?? []).some((r) => r.label.startsWith('Out-of-scope'))).toBe(
      false,
    );
    expect(form({ ...base, outOfScopeInsights: [], outOfScopeInsightsOmitted: 0 })).toEqual(before);
  });

  it('never moves the decision default', () => {
    const decision = (d: unknown) =>
      (form(d).fields.find((f) => f.id === 'decision') as { default?: string }).default;
    expect(decision({ ...base, outOfScopeInsights: [insight] })).toBe('approve');
  });
});

describe('gate-2 house rules', () => {
  const ran = { ran: true, passed: true, output: '' };
  const base = {
    verify: { test: ran, lint: ran, typecheck: ran },
    allPassed: true,
    validation: {
      verdict: 'VALID',
      summary: '',
      openIssues: [],
      failedDimensions: [],
      fixesApplied: 0,
      exhaustedBudget: false,
      converged: true,
      churnFiles: [],
      report: '',
    },
    testManagement: {
      line: 'Test management (none): created 0, updated 0, deleted 0; related tests PASS',
      testsPassed: true,
    },
    browser: null,
    codeReview: {
      peerVerdict: 'APPROVE',
      securityVerdict: 'SECURE',
      blocking: false,
      reviewIncomplete: false,
      peerFindings: [],
      securityFindings: [],
      lensFindings: [],
      positives: [],
    },
    codeAudit: null,
    adversarial: null,
    liveBrowser: null,
    runtimeSmoke: { ran: true, passed: true, httpStatus: 200, url: 'u', errorExcerpt: '' },
  };
  const entry = { shortId: '42ac658a', title: 'No inline SVGs', why: { scope: 'always' } };
  const rules = (over: Record<string, unknown> = {}) => ({
    mode: 'review',
    entries: [],
    omitted: [],
    violations: [],
    conflicts: [],
    ...over,
  });
  const form = (detected: unknown) =>
    gate2VerifyApprovalStep.form!({} as never, detected as never)!;
  const labels = (detected: unknown) => (form(detected).statusSummary ?? []).map((r) => r.label);
  const decision = (detected: unknown) =>
    (form(detected).fields.find((f) => f.id === 'decision') as { default?: string }).default;

  const holding = [
    [
      'a conflict',
      rules({
        entries: [entry],
        conflicts: [{ rule: '42ac658a', reason: 'the spec requires it' }],
      }),
    ],
    [
      'a violation',
      rules({
        entries: [entry],
        violations: [
          { shortId: '42ac658a', title: 'No inline SVGs', file: 'a.php:1', description: 'inline' },
        ],
      }),
    ],
    ['rules that could not be read', rules({ reason: 'unavailable', errorClass: 'timeout' })],
    ['a prompt that was too large', rules({ reason: 'too_large' })],
    [
      'a rule left out',
      rules({ entries: [entry], omitted: [{ title: 'Did not fit', why: 'budget' }] }),
    ],
  ] as const;
  const harmless = [
    ['rules checked', rules({ entries: [entry] })],
    ['house rules switched off', rules({ reason: 'switched_off' })],
    ['nothing to say', rules()],
  ] as const;

  it('puts the row right after the validation row, ahead of every other', () => {
    expect(labels({ ...base, houseRules: holding[0][1] })).toEqual([
      'Tests',
      'Lint',
      'Typecheck',
      'Implementation validation',
      'House rules',
      'Test management',
      'Code review',
      'Runtime smoke',
    ]);
  });

  it.each(holding)('%s holds Approve off its default, however green the rest is', (_name, data) => {
    expect(decision(base)).toBe('approve');
    expect(decision({ ...base, houseRules: data })).toBe('reject');
  });

  it.each(harmless)('%s leaves the default at approve', (_name, data) => {
    expect(decision({ ...base, houseRules: data })).toBe('approve');
  });

  it('shows what the stamp and the validator found, from the payload alone', () => {
    const row = (form({ ...base, houseRules: holding[1][1] }).statusSummary ?? []).find(
      (r) => r.label === 'House rules',
    );
    expect(row).toMatchObject({ status: 'fail', statusLabel: 'VIOLATED', defaultOpen: true });
    expect(row?.body).toContain('inline');
  });

  it('renders a payload persisted before the field existed, or with nothing to say, exactly as before', () => {
    const before = JSON.stringify(form(base));
    expect(labels(base)).not.toContain('House rules');
    expect(JSON.stringify(form({ ...base, houseRules: null }))).toBe(before);
    expect(JSON.stringify(form({ ...base, houseRules: undefined }))).toBe(before);
    expect(JSON.stringify(form({ ...base, houseRules: rules() }))).toBe(before);
  });

  it('shows the row when 07b ran no validation row of its own', () => {
    expect(labels({ ...base, validation: null, houseRules: holding[0][1] })).toContain(
      'House rules',
    );
  });
});

describe('gate-2 reviewer personas', () => {
  const ran = { ran: true, passed: true, output: '' };
  const base = {
    verify: { test: ran, lint: ran, typecheck: ran },
    allPassed: true,
    validation: null,
    testManagement: null,
    browser: null,
    codeReview: null,
    codeAudit: null,
    adversarial: null,
    liveBrowser: null,
    runtimeSmoke: { ran: true, passed: true, httpStatus: 200, url: 'u', errorExcerpt: '' },
  };
  const form = (detected: unknown) =>
    gate2VerifyApprovalStep.form!({} as never, detected as never)!;
  const edited = {
    state: 'edited' as const,
    edits: [
      { id: 'peer-reviewer', rel: '.claude/agents/peer-reviewer.md', change: 'edited' as const },
    ],
  };

  it('names the persona edit without claiming a persona was dispatched', () => {
    const row = (form({ ...base, reviewerPersonas: edited }).statusSummary ?? []).find(
      (r) => r.label === 'Reviewer personas',
    )!;
    expect(row.status).toBe('warn');
    expect(row.statusLabel).toBe('EDITED');
    expect(row.defaultOpen).toBe(true);
    expect(row.body).toContain('.claude/agents/peer-reviewer.md');
    expect(row.body).toContain('when they receive a persona at all');
    expect(row.body).not.toContain('copy judged this change');
  });

  it('says so when the fork point could not be checked', () => {
    const row = (
      form({ ...base, reviewerPersonas: { state: 'unknown' } }).statusSummary ?? []
    ).find((r) => r.label === 'Reviewer personas')!;
    expect(row.statusLabel).toBe('NOT CHECKED');
    expect(row.status).toBe('info');
  });

  it('renders a payload persisted before the field existed, or one with nothing edited, exactly as before', () => {
    const before = JSON.stringify(form(base));
    expect(before).not.toContain('Reviewer personas');
    expect(JSON.stringify(form({ ...base, reviewerPersonas: undefined }))).toBe(before);
    expect(JSON.stringify(form({ ...base, reviewerPersonas: { state: 'unchanged' } }))).toBe(
      before,
    );
  });

  it('never moves the decision default', () => {
    const decision = (d: unknown) =>
      (form(d).fields.find((f) => f.id === 'decision') as { default?: string }).default;
    expect(decision(base)).toBe('approve');
    expect(decision({ ...base, reviewerPersonas: edited })).toBe('approve');
    expect(decision({ ...base, reviewerPersonas: { state: 'unknown' } })).toBe('approve');
  });
});

describe('recurrenceTag', () => {
  const map = new Map<string, number[]>([
    [recurrenceKey('peer-reviewer', 'src/a.ts'), [0, 2]],
    [recurrenceKey('peer-reviewer', 'src/once.ts'), [1]],
  ]);

  it('is empty on a finding with no history — most findings, most rounds', () => {
    expect(recurrenceTag(map, 'peer-reviewer', 'src/new.ts')).toBe('');
    expect(recurrenceTag(new Map(), 'peer-reviewer', 'src/a.ts')).toBe('');
  });

  it('counts rounds including this one', () => {
    expect(recurrenceTag(map, 'peer-reviewer', 'src/a.ts')).toBe('[repeat x3] ');
    expect(recurrenceTag(map, 'peer-reviewer', 'src/once.ts')).toBe('[repeat x2] ');
  });

  it('is scoped to the reviewer — one reviewer repeating is not another repeating', () => {
    expect(recurrenceTag(map, 'security-code-reviewer', 'src/a.ts')).toBe('');
  });

  it('survives a finding whose path is missing or not a string', () => {
    expect(recurrenceTag(map, 'peer-reviewer', undefined)).toBe('');
    expect(recurrenceTag(map, 'peer-reviewer', 42)).toBe('');
  });
});

describe('gate-2 discloses what was not reviewed', () => {
  const baseDetect = (validation: Record<string, unknown> | null) =>
    ({
      verify: { test: null, lint: null, typecheck: null },
      allPassed: true,
      validation,
      testManagement: null,
      browser: null,
      codeReview: null,
      codeAudit: null,
      adversarial: null,
      liveBrowser: null,
      runtimeSmoke: null,
    }) as never;

  const validation = (excludedDimensions: string[]) => ({
    verdict: 'VALID',
    summary: 'looks fine',
    openIssues: [],
    failedDimensions: [],
    excludedDimensions,
    fixesApplied: 0,
    exhaustedBudget: false,
    converged: true,
    churnFiles: [],
    report: '',
  });

  const validationBody = (excluded: string[]): string => {
    const schema = gate2VerifyApprovalStep.form!({} as never, baseDetect(validation(excluded)))!;
    const row = (schema.statusSummary ?? []).find((r) => r.label === 'Implementation validation');
    return row?.body ?? '';
  };

  // A dimension nobody scored yields the same empty finding list as one that passed.
  // Saying so is the only thing that keeps a narrowed review from reading as clean.
  it('names the dimensions this run did not score', () => {
    const body = validationBody(['Accessibility', 'Internationalization']);
    expect(body).toContain('## Not reviewed');
    expect(body).toContain('Accessibility, Internationalization');
    expect(body).toContain('their absence is not a pass');
  });

  it('says nothing when every dimension was scored', () => {
    expect(validationBody([])).not.toContain('## Not reviewed');
  });

  // Step outputs are persisted: a task validated before this field existed has none.
  it('says nothing when the stored 07b output predates the field', () => {
    const v = validation([]) as Record<string, unknown>;
    delete v.excludedDimensions;
    const schema = gate2VerifyApprovalStep.form!({} as never, baseDetect(v))!;
    const row = (schema.statusSummary ?? []).find((r) => r.label === 'Implementation validation');
    expect(row?.body ?? '').not.toContain('## Not reviewed');
  });
});

// 07b stores {listed, total} of the list its latest validator pass was given. The review and QA rows
// say when their agents were given less than the whole change, and Approve is not their default then;
// the validation row has to do the same.
describe('gate-2 validation row: how much of the change the validator was given', () => {
  const ctx = {
    taskId: 'task-1',
    repoPath: '/repos/u/r',
    round: 0,
    db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;
  const passedRun = { ran: true, passed: true, command: 'pnpm run check', output: '' };
  const GIVEN = 'only 2 of 3 changed files were given to the agents — 1 were not looked at';
  const UNREAD =
    'the change could not be re-read after a fix — files the fix added, if any, were not looked at';

  const stored07b = {
    valid: {
      output: {
        verdict: 'VALID',
        summary: 'looks fine',
        issues: [],
        dimensions: [],
        excludedDimensions: [],
        fixesApplied: [],
        converged: true,
        churnFiles: [],
        report: '',
      },
      iterations: [],
    },
    issues: {
      output: {
        verdict: 'ISSUES_FOUND',
        summary: 'two problems',
        issues: [{ severity: 'high', file: 'src/a.ts:3', description: 'stale caller' }],
        dimensions: [
          { name: 'Security', status: 'FAIL', note: 'open redirect' },
          { name: 'Performance', status: 'PASS' },
        ],
        excludedDimensions: ['Accessibility'],
        fixesApplied: ['moved it', 'renamed it'],
        converged: false,
        churnFiles: ['src/a.ts'],
        report: 'REPORT TAIL',
      },
      iterations: [{ exhaustedBudget: true }],
    },
    unparseable: {
      output: {
        verdict: 'UNPARSEABLE',
        summary: 'Validator output could not be parsed; review the raw report at gate 2.',
        issues: [],
        dimensions: [],
        excludedDimensions: [],
        fixesApplied: [],
        converged: true,
        churnFiles: [],
        report: 'raw reply',
      },
      iterations: [],
    },
  };

  // The rows and defaults the unchanged gate rendered for these three outputs, captured before it
  // learned to read coverage. An output with no coverage field has to render exactly this.
  const BEFORE = {
    valid: {
      row: {
        label: 'Implementation validation',
        status: 'pass',
        statusLabel: 'VALID',
        body: '**Verdict:** VALID\n\nlooks fine',
        defaultOpen: false,
      },
      decision: 'approve',
    },
    issues: {
      row: {
        label: 'Implementation validation',
        status: 'fail',
        statusLabel: 'ISSUES_FOUND',
        detail: 'budget exhausted • did not converge',
        body: [
          '**Verdict:** ISSUES_FOUND',
          '',
          'two problems',
          '',
          '**Fixes applied by the fix loop:** 2',
          '',
          '> ⚠️ **Fix budget exhausted** — the validator still reported issues on its final pass.',
          '> Review the open issues below before approving.',
          '',
          '> ⚠️ **Validation did not converge** — the validator/fixer kept re-flagging src/a.ts across rounds without resolving it, so the loop stopped instead of burning more rounds. A human decision is needed.',
          '',
          '## Failed review dimensions',
          '- Security: open redirect',
          '',
          '## Not reviewed',
          'This run did not score Accessibility — they are scoped out for this',
          'repository or task. No finding above covers them, and their absence is not a pass.',
          '',
          '## Open issues',
          '- [high] src/a.ts:3 stale caller',
          '',
          '## Validator report (excerpt)',
          '',
          'REPORT TAIL',
        ].join('\n'),
        defaultOpen: true,
      },
      decision: 'reject',
    },
    unparseable: {
      row: {
        label: 'Implementation validation',
        status: 'warn',
        statusLabel: 'UNPARSEABLE',
        body: [
          '**Verdict:** UNPARSEABLE',
          '',
          'Validator output could not be parsed; review the raw report at gate 2.',
          '',
          "> ⚠️ The validator's output could not be parsed — review the report excerpt below.",
          '',
          '## Validator report (excerpt)',
          '',
          'raw reply',
        ].join('\n'),
        defaultOpen: true,
      },
      decision: 'reject',
    },
  };

  beforeEach(() => {
    m.getTaskEnvTemplate.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.hasWorkspaceEntry.mockReset().mockResolvedValue(false);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    m.loadGateHouseRules.mockReset().mockResolvedValue(null);
    m.changeFingerprint.mockReset().mockResolvedValue(null);
  });

  /** The gate over a green verification and the 07b output a task stored, from detect to the form. */
  async function gate(
    which: keyof typeof stored07b,
    coverage?: { listed?: number; total: number; scanFailed?: true },
    extra: Record<string, unknown> = {},
  ) {
    const { output: stored, iterations } = stored07b[which];
    const output = { ...stored, ...extra };
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify') {
          return {
            output: {
              test: passedRun,
              lint: passedRun,
              typecheck: passedRun,
              passed: true,
              runtimeSmoke: null,
            },
          };
        }
        if (selectorId(id) === '07b-phase-4-validate') {
          return {
            output: coverage === undefined ? output : { ...output, changedFilesCoverage: coverage },
            iterations,
          };
        }
        return null;
      },
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const schema = gate2VerifyApprovalStep.form!(ctx, detected)!;
    return {
      detected,
      row: (schema.statusSummary ?? []).find((r) => r.label === 'Implementation validation'),
      decision: (schema.fields.find((f) => f.id === 'decision') as { default?: string }).default,
    };
  }

  it('persists only the bounded gate shape with the original position', async () => {
    m.loadUnactedInsights.mockResolvedValueOnce({
      insights: [
        {
          id: 'insight-v1-stable',
          legacyId: 'i-3',
          sourceStep: 'review',
          title: 'Fix\u0085it',
          location: 'a.ts',
          description: 'd'.repeat(5000),
          identity: 'a.ts::fix it',
          picked: false,
          sourceRefs: [],
        },
      ],
      omitted: 2,
    });
    const { detected } = await gate('valid');
    expect(detected.outOfScopeInsights).toEqual([
      {
        id: 'i-3',
        sourceStep: 'review',
        title: 'Fix it',
        location: 'a.ts',
        description: 'd'.repeat(200),
      },
    ]);
    expect(detected.outOfScopeInsightsOmitted).toBe(2);
  });

  it('reads what 07b stored into the payload, with the cap it implies', async () => {
    expect((await gate('valid', { listed: 2, total: 3 })).detected.validation?.coverage).toEqual({
      listed: 2,
      total: 3,
      truncated: true,
    });
    expect((await gate('valid', { listed: 3, total: 3 })).detected.validation?.coverage).toEqual({
      listed: 3,
      total: 3,
      truncated: false,
    });
    expect((await gate('valid', { total: 3 })).detected.validation?.coverage).toEqual({
      listed: 3,
      total: 3,
      truncated: false,
    });
    expect((await gate('valid')).detected.validation?.coverage ?? null).toBeNull();
    expect(m.loadUnactedInsights).toHaveBeenCalledWith(expect.anything(), 'task-1', {
      limit: INSIGHTS_AT_GATE,
    });
  });

  it('calls a VALID verdict over part of the change PARTIAL, names the cap, and does not default to approve', async () => {
    const { row, decision } = await gate('valid', { listed: 2, total: 3 });
    expect(row).toMatchObject({ status: 'warn', statusLabel: 'PARTIAL', defaultOpen: true });
    expect(row?.detail).toBe(GIVEN);
    expect(row?.body).toContain(`## Coverage\n- ${GIVEN}`);
    expect(decision).toBe('reject');
  });

  it('keeps the verdict as the label when the pass also found issues, and names the cap beside the flags', async () => {
    const { row, decision } = await gate('issues', { listed: 2, total: 3 });
    expect(row).toMatchObject({ status: 'fail', statusLabel: 'ISSUES_FOUND' });
    expect(row?.detail).toBe(`budget exhausted • did not converge; ${GIVEN}`);
    const body = row?.body ?? '';
    expect(body.indexOf('## Not reviewed')).toBeLessThan(body.indexOf('## Coverage'));
    expect(body.indexOf('## Coverage')).toBeLessThan(body.indexOf('## Open issues'));
    expect(decision).toBe('reject');
  });

  it('reads the flag 07b stored into the payload, and none where 07b stored none', async () => {
    expect(
      (await gate('valid', { listed: 3, total: 3, scanFailed: true })).detected.validation
        ?.coverage,
    ).toEqual({ listed: 3, total: 3, truncated: false, scanFailed: true });
    const plain = (await gate('valid', { listed: 3, total: 3 })).detected.validation?.coverage;
    expect(plain).toEqual({ listed: 3, total: 3, truncated: false });
    expect('scanFailed' in plain!).toBe(false);
  });

  it('calls a VALID verdict over a change a fix left unread PARTIAL, says so, and does not default to approve', async () => {
    const { row, decision } = await gate('valid', { listed: 3, total: 3, scanFailed: true });
    expect(row).toMatchObject({ status: 'warn', statusLabel: 'PARTIAL', defaultOpen: true });
    expect(row?.detail).toBe(UNREAD);
    expect(row?.body).toContain(`## Coverage\n- ${UNREAD}`);
    expect(decision).toBe('reject');
  });

  it('keeps the verdict as the label when that pass also found issues, and names the unread change beside the flags', async () => {
    const { row, decision } = await gate('issues', { listed: 3, total: 3, scanFailed: true });
    expect(row).toMatchObject({ status: 'fail', statusLabel: 'ISSUES_FOUND' });
    expect(row?.detail).toBe(`budget exhausted • did not converge; ${UNREAD}`);
    expect(decision).toBe('reject');
  });

  it('names the cap and the unread change together when the list was capped too', async () => {
    const { row, decision } = await gate('valid', { listed: 2, total: 3, scanFailed: true });
    expect(row).toMatchObject({ status: 'warn', statusLabel: 'PARTIAL' });
    expect(row?.detail).toBe(`${GIVEN}; ${UNREAD}`);
    expect(row?.body).toContain(`## Coverage\n- ${GIVEN}; ${UNREAD}`);
    expect(decision).toBe('reject');
  });

  const SCAN =
    "the change could not be read in full — files missing from the agents' list, if any, were not looked at";

  it('words a failed scan behind the first validator pass as that, not as a failed re-read after a fix', async () => {
    const { detected, row, decision } = await gate(
      'valid',
      { listed: 3, total: 3, scanFailed: true },
      { validatorPasses: 1 },
    );
    expect(detected.validation?.coverage).toEqual({
      listed: 3,
      total: 3,
      truncated: false,
      scanFailed: true,
      beforeAnyFix: true,
    });
    expect(row).toMatchObject({ status: 'warn', statusLabel: 'PARTIAL', defaultOpen: true });
    expect(row?.detail).toBe(SCAN);
    expect(row?.body).toContain(`## Coverage\n- ${SCAN}`);
    expect(decision).toBe('reject');
  });

  it('keeps the re-read wording once a validator pass has followed a fix', async () => {
    const { detected, row } = await gate(
      'valid',
      { listed: 3, total: 3, scanFailed: true },
      { validatorPasses: 2 },
    );
    expect('beforeAnyFix' in detected.validation!.coverage!).toBe(false);
    expect(row?.detail).toBe(UNREAD);
  });

  it('names the cap and a failed scan behind the first pass together', async () => {
    const { row } = await gate(
      'valid',
      { listed: 2, total: 3, scanFailed: true },
      { validatorPasses: 1 },
    );
    expect(row?.detail).toBe(`${GIVEN}; ${SCAN}`);
  });

  it.each(['valid', 'issues', 'unparseable'] as const)(
    'renders a %s 07b output that has no coverage field exactly as it always did',
    async (which) => {
      const { row, decision } = await gate(which);
      expect({ row, decision }).toEqual(BEFORE[which]);
    },
  );

  it.each(['valid', 'issues'] as const)(
    'renders a %s 07b output whose list covered the change as it renders one with no field',
    async (which) => {
      const covered = await gate(which, { listed: 3, total: 3 });
      expect({ row: covered.row, decision: covered.decision }).toEqual(BEFORE[which]);
    },
  );
});

describe('gate-2 coverage rows: a scan that failed behind the list', () => {
  const ctx = {
    taskId: 'task-1',
    repoPath: '/repos/u/r',
    round: 0,
    db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;
  const passedRun = { ran: true, passed: true, command: 'pnpm run check', output: '' };
  const NOTE =
    "the change could not be read in full — files missing from the agents' list, if any, were not looked at";
  const FLAGGED = { listed: 3, total: 3, truncated: false, scanFailed: true };
  const COVERED = { listed: 3, total: 3, truncated: false };

  type Step = 'validation' | 'review' | 'audit' | 'qa';
  const LABELS: Record<Step, string> = {
    validation: 'Implementation validation',
    review: 'Code review',
    audit: 'Code audit (broad)',
    qa: 'Adversarial QA (poc)',
  };

  beforeEach(() => {
    m.getTaskEnvTemplate.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.hasWorkspaceEntry.mockReset().mockResolvedValue(false);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    m.loadGateHouseRules.mockReset().mockResolvedValue(null);
    m.changeFingerprint.mockReset().mockResolvedValue(null);
  });

  /** The gate over a green verification and the four stored outputs, each given the coverage named for it. */
  async function gate(
    coverage: Partial<Record<Step, Record<string, unknown>>>,
    extraLenses: unknown[] = [],
  ) {
    const given = (step: Step, key: string) =>
      coverage[step] === undefined ? {} : { [key]: coverage[step] };
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        switch (selectorId(id)) {
          case '08-phase-5-verify':
            return {
              output: {
                test: passedRun,
                lint: passedRun,
                typecheck: passedRun,
                passed: true,
                runtimeSmoke: null,
              },
            };
          case '07b-phase-4-validate':
            return {
              output: {
                verdict: 'VALID',
                summary: 'looks fine',
                issues: [],
                dimensions: [],
                excludedDimensions: [],
                fixesApplied: [],
                converged: true,
                churnFiles: [],
                report: '',
                validatorPasses: 1,
                ...given('validation', 'changedFilesCoverage'),
              },
              iterations: [],
            };
          case '08c-code-review':
            return {
              output: {
                reviewed: true,
                blocking: false,
                peer: { verdict: 'APPROVE', findings: [], positives: [] },
                security: { verdict: 'SECURE', findings: [] },
                extraLenses,
                ...given('review', 'coverage'),
              },
            };
          case '08c2-code-audit':
            return { output: { audited: true, findings: [], ...given('audit', 'coverage') } };
          case '08d-adversarial-qa':
            return {
              output: {
                ran: true,
                level: 'poc',
                blocking: false,
                qaIncomplete: false,
                counts: { critical: 0, high: 0, total: 0 },
                findings: [],
                ...given('qa', 'coverage'),
              },
            };
          default:
            return null;
        }
      },
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const schema = gate2VerifyApprovalStep.form!(ctx, detected)!;
    return {
      rows: schema.statusSummary ?? [],
      decision: (schema.fields.find((f) => f.id === 'decision') as { default?: string }).default,
    };
  }

  it('carries test-quality findings through detect and form under the additional-lenses label', async () => {
    const { rows } = await gate({}, [
      {
        id: 'test-quality-reviewer',
        title: 'Test Quality Reviewer',
        verdict: 'DISCUSS',
        findings: [
          {
            severity: 'high',
            path: 'src/parse.ts',
            lines: '12',
            issue: 'Missing rejection test',
            refuted: true,
          },
        ],
      },
    ]);
    const review = rows.find((r) => r.label === 'Code review');
    expect(review?.body).toContain('## Additional review lenses');
    expect(review?.body).toContain(
      '[refuted] [Test Quality Reviewer] [high] src/parse.ts:12 Missing rejection test',
    );
    expect(review?.detail).toBe('peer APPROVE, security SECURE, +1 lens finding');
  });

  it('renders stored pre-test-quality output with the original three lenses unchanged', async () => {
    const { rows, decision } = await gate({}, [
      {
        id: 'operational-reviewer',
        title: 'Operational Reviewer',
        verdict: 'DISCUSS',
        findings: [
          {
            severity: 'medium',
            path: 'src/health.ts',
            lines: '10',
            issue: 'Health signal is missing',
            fix: 'Add a health signal',
          },
        ],
      },
      {
        id: 'performance-reviewer',
        title: 'Performance Reviewer',
        verdict: 'DISCUSS',
        findings: [
          {
            severity: 'high',
            path: 'src/query.ts',
            lines: '20',
            issue: 'Repeated query',
            refuted: true,
          },
        ],
      },
      {
        id: 'simplicity-reviewer',
        title: 'Simplicity Reviewer',
        verdict: 'DISCUSS',
        findings: [
          {
            severity: 'low',
            path: 'src/helper.ts',
            lines: '30',
            issue: 'Existing helper can be reused',
          },
        ],
      },
    ]);
    expect(rows.find((r) => r.label === 'Code review')).toEqual({
      label: 'Code review',
      status: 'pass',
      statusLabel: 'OK',
      detail: 'peer APPROVE, security SECURE, +3 lens findings',
      body: [
        '**Peer review:** APPROVE',
        '**Security review:** SECURE',
        '',
        '## Additional review lenses',
        '- [Operational Reviewer] [medium] src/health.ts:10 Health signal is missing → Add a health signal',
        '- [refuted] [Performance Reviewer] [high] src/query.ts:20 Repeated query',
        '- [Simplicity Reviewer] [low] src/helper.ts:30 Existing helper can be reused',
      ].join('\n'),
      defaultOpen: false,
    });
    expect(decision).toBe('approve');
  });

  it('reads each of the four rows as PARTIAL, and names the failed scan', async () => {
    const { rows, decision } = await gate({
      validation: FLAGGED,
      review: FLAGGED,
      audit: FLAGGED,
      qa: FLAGGED,
    });
    for (const label of Object.values(LABELS)) {
      const row = rows.find((r) => r.label === label);
      expect(row?.statusLabel, label).toBe('PARTIAL');
      expect(row?.detail, label).toContain(NOTE);
    }
    // The adversarial row states its coverage in the detail only, with a cap as with a failed scan.
    for (const step of ['validation', 'review', 'audit'] as const) {
      const body = rows.find((r) => r.label === LABELS[step])?.body ?? '';
      expect(body, step).toContain(`## Coverage\n- ${NOTE}`);
    }
    expect(decision).toBe('reject');
  });

  it.each([
    ['validation', 'reject'],
    ['review', 'reject'],
    ['qa', 'reject'],
    ['audit', 'approve'],
  ] as const)(
    'reads a failed scan behind the %s list as PARTIAL on its own row and leaves the default at %s',
    async (step, expected) => {
      const { rows, decision } = await gate({ [step]: FLAGGED });
      expect(rows.find((r) => r.label === LABELS[step])?.statusLabel).toBe('PARTIAL');
      const others = Object.entries(LABELS).filter(([key]) => key !== step);
      for (const [, label] of others) {
        expect(rows.find((r) => r.label === label)?.statusLabel, label).not.toBe('PARTIAL');
      }
      expect(decision).toBe(expected);
    },
  );

  it('renders outputs whose list covered the change exactly as it renders outputs that stored no coverage', async () => {
    const covered = await gate({
      validation: { listed: 3, total: 3 },
      review: COVERED,
      audit: COVERED,
      qa: COVERED,
    });
    const bare = await gate({});
    expect(covered).toEqual(bare);
    expect(covered.decision).toBe('approve');
    expect(JSON.stringify(covered.rows)).not.toContain('could not be read in full');
  });
});

const tracePass = (iteration: number, result: string, omitted = 0) => ({
  iteration,
  applyOutput: {
    method: 'mcp',
    source: 'tester',
    testerTrace: {
      status: 'reported',
      rows: [{ action: 'click', target: 'Save', result, screenshot: 'save.webp' }],
      omitted,
    },
  },
});

it('reserves every trace heading and spends the remaining UTF-8 bytes newest first', () => {
  expect(TESTER_TRACE_MARKDOWN_BYTES).toBe(65536);
  const old = tracePass(0, 'first', 2);
  const recent = tracePass(2, '👀👀👀');
  const expected = renderTesterTrace(3, [
    {
      ...old,
      applyOutput: {
        ...old.applyOutput,
        testerTrace: { status: 'unavailable', rows: [], omitted: 3 },
      },
    },
    recent,
  ])!;
  const full = renderTesterTrace(3, [recent, old])!;
  expect(full).toContain('first');
  expect(full.indexOf('first')).toBeLessThan(full.indexOf('👀'));
  const limit = Buffer.byteLength(full) - 1;
  expect(renderTesterTrace(3, [old, recent], limit + 1)).toBe(full);
  const body = renderTesterTrace(3, [old, recent], limit)!;
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(limit);
  expect(body).toContain('Round 3, pass 0');
  expect(body).toContain('3 omitted');
  expect(body).not.toContain('first');
  expect(body).toContain('👀👀👀');
  expect(expected).toContain('unavailable');
  expect(renderTesterTrace(3, [old, recent], 1)).toBeUndefined();
});

describe('gate-2 verification results read from 08', () => {
  const ctx = {
    taskId: 'task-1',
    repoPath: '/repos/u/r',
    round: 0,
    db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;
  const skipped = { ran: false, passed: false, command: null, output: 'skipped' };
  const passedRun = { ran: true, passed: true, command: 'pnpm run check', output: '' };

  function stored(lint: unknown, others: unknown = skipped): void {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? { output: { test: others, lint, typecheck: others, passed: true, runtimeSmoke: null } }
          : null,
    );
  }

  beforeEach(() => {
    m.getTaskEnvTemplate.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.hasWorkspaceEntry.mockReset().mockResolvedValue(false);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    m.loadGateHouseRules.mockReset().mockResolvedValue(null);
    m.changeFingerprint.mockReset().mockResolvedValue(null);
  });

  describe('tester-reported trace', () => {
    const hostile = '```\n## Forged ![x](https://example.test)';
    const first = tracePass(0, hostile, 1);
    const fixer = {
      ...tracePass(1, 'ignored'),
      applyOutput: { ...tracePass(1, 'ignored').applyOutput, source: 'fixer' },
      exhaustedBudget: true,
    };
    const output = {
      ran: true,
      skipped: false,
      method: 'mcp',
      passed: false,
      failures: [],
      visualVerdict: null,
      checklistMarkdown: null,
      appUrl: 'http://app',
      consoleErrors: [],
      networkErrors: [],
    };
    const row = { round: 4, output, iterations: [first, fixer] };
    const detect = async (overrides: object = {}) => {
      m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify')
          return {
            output: {
              test: passedRun,
              lint: passedRun,
              typecheck: passedRun,
              passed: true,
              runtimeSmoke: {
                ran: true,
                passed: false,
                httpStatus: 503,
                url: 'http://app',
                errorExcerpt: '',
              },
            },
          };
        if (selectorId(id) === '08a-browser-verify') return { ...row, ...overrides };
        return null;
      });
      return gate2VerifyApprovalStep.detect!(ctx);
    };

    it('follows the live notice after an exhausted fixer without a gallery', async () => {
      const detected = await detect();
      expect(detected.screenshotsArtifactPath).toBeNull();
      const liveBrowser = { available: false, reason: 'offline', appUrl: null };
      const form = gate2VerifyApprovalStep.form!(ctx, { ...detected, liveBrowser })!;
      expect(form.infoSections?.map((s) => s.title)).toEqual([
        'Live browser unavailable',
        'Tester-reported trace',
      ]);
      const section = form.infoSections![1]!;
      expect(section.defaultOpen).toBe(false);
      expect(section.body).toContain('Round 4, pass 0');
      expect(section.body).toContain('1 omitted');
      expect(section.body).not.toContain('ignored');
      const fences = scanFences(section.body.split('\n'));
      expect(fences).toHaveLength(1);
      expect(fences[0]!.close).not.toBeNull();
      expect(fences[0]!.content[0]).toContain(
        '1. click → Save → ``` ## Forged ![x](https://example.test) → save.webp',
      );
    });

    it('ignores other producers, incomplete steps, other methods and malformed evidence', async () => {
      for (const overrides of [
        { stepId: 'module.example.browser' },
        { status: 'pending' },
        { output: { ...output, method: 'interactive' } },
        { output: { ...output, consoleErrors: 123 } },
        { iterations: [{ iteration: 0, applyOutput: { ...first.applyOutput, method: 'manual' } }] },
        {
          iterations: [
            { iteration: 0, applyOutput: { ...first.applyOutput, testerTrace: { rows: 'raw' } } },
          ],
        },
      ]) {
        const other = await detect(overrides);
        expect(gate2VerifyApprovalStep.form!(ctx, other)!.infoSections).toBeUndefined();
      }
    });

    it('keeps the original approval default and smoke severity with or without screenshot evidence', async () => {
      for (const verificationIncomplete of [true, false]) {
        const passed = { ...output, passed: true, verificationIncomplete };
        const current = gate2VerifyApprovalStep.form!(
          ctx,
          await detect({ output: passed, iterations: [first] }),
        )!;
        const legacy = gate2VerifyApprovalStep.form!(
          ctx,
          await detect({ output: passed, iterations: [] }),
        )!;
        expect(legacy.infoSections).toBeUndefined();
        expect(current.infoSections).toHaveLength(1);
        expect(current.fields).toEqual(legacy.fields);
        expect(current.statusSummary).toEqual(legacy.statusSummary);
        expect(current.fields.find((f) => f.id === 'decision')).toMatchObject({
          default: verificationIncomplete ? 'reject' : 'approve',
        });
        expect(current.statusSummary?.find((r) => r.label === 'Runtime smoke')?.status).toBe(
          verificationIncomplete ? 'fail' : 'warn',
        );
      }
    });

    it('keeps a legacy park and a reset free of trace data even when the gallery survives', async () => {
      m.hasWorkspaceEntry.mockResolvedValue(true);
      const legacy = await detect({
        iterations: [
          {
            iteration: 0,
            applyOutput: { method: 'mcp', source: 'tester' },
            llmOutput: { trace: ['raw'] },
          },
        ],
      });
      expect(legacy.browser).not.toHaveProperty('testerTraceMarkdown');
      const parked = JSON.parse(JSON.stringify(legacy));
      const reset = await detect({ status: 'pending', output: null, iterations: [] });
      for (const saved of [parked, reset]) {
        expect(saved.screenshotsArtifactPath).toBeTruthy();
        expect(gate2VerifyApprovalStep.form!(ctx, saved)?.infoSections).toBeUndefined();
      }
    });
  });

  it.each([
    ['inch mark', '{"passed":true,"failures":[],"notes":"the 12" banner renders"}'],
    ['truncated list', '{"passed":true,"failures":['],
  ])('holds a cut browser pass for review without a repair (%s)', async (_, llmOutput) => {
    const output = await browserVerifyStep.apply(ctx, {
      detected: { available: true, mode: 'mcp', appUrl: 'https://app.ddev.site' },
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmOutput,
    } as never);
    expect
      .soft(output)
      .toMatchObject({ passed: false, verificationIncomplete: true, fixScope: null });
    expect.soft(browserVerifyStep.fixLoop!.evaluate(output)).toBeNull();
    expect(
      browserVerifyStep.loop!.shouldContinue({ iteration: 0, applyOutput: output } as never),
    ).toBe(false);

    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
      if (selectorId(id) === '08-phase-5-verify')
        return { output: { test: passedRun, lint: passedRun, typecheck: passedRun, passed: true } };
      return selectorId(id) === '08a-browser-verify' ? { output } : null;
    });
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    const row = form.statusSummary?.find((r) => r.label === 'Browser testing');
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'reject' });
    expect.soft(row).toMatchObject({ status: 'warn', statusLabel: 'NOT VERIFIED' });
    expect(row?.body).toMatch(/tester.*report.*(cut off|unreadable)/i);
  });

  it.each([
    ['08a-browser-verify', true, true, true],
    ['08a-browser-verify', true, true, false],
    ['08a-browser-verify', false, false, false],
    ['module.example.browser', false, false, false],
    ['module.example.browser', true, false, false],
  ] as const)(
    'keeps the failed browser evidence and Reject for %s with environmentFailure present: %s',
    async (stepId, hasField, stopped, replay) => {
      m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify')
          return {
            output: {
              test: passedRun,
              lint: passedRun,
              typecheck: passedRun,
              passed: true,
              runtimeSmoke: {
                ran: true,
                passed: false,
                httpStatus: 503,
                url: 'http://app',
                errorExcerpt: '',
              },
            },
          };
        if (selectorId(id) === '08a-browser-verify')
          return {
            stepId,
            output: {
              ran: true,
              skipped: false,
              method: 'mcp',
              passed: false,
              failures: [{ description: 'Installer unavailable', evidence: '01-down.webp' }],
              resultStatus: 'failed',
              visualVerdict: null,
              checklistMarkdown: null,
              appUrl: 'https://app.ddev.site',
              consoleErrors: [],
              networkErrors: [],
              degradedNote: stopped ? undefined : 'Automatic repair stopped.',
              ...(hasField
                ? {
                    environmentFailure: {
                      ...(replay
                        ? {
                            reason: 'base_reproduced',
                            source: 'replay',
                            baseSha: 'abcd'.repeat(10),
                          }
                        : { reason: 'prose_only_5xx', source: 'prepare' }),
                      httpStatus: 503,
                      failureIndices: [0],
                    },
                  }
                : {}),
            },
          };
        return null;
      });
      const detected = await gate2VerifyApprovalStep.detect!(ctx);
      const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
      const browser = form.statusSummary?.find((r) => r.label === 'Browser testing');
      expect(browser).toMatchObject({ status: 'fail', statusLabel: 'FAIL', defaultOpen: true });
      expect(browser?.body).toContain('Installer unavailable (01-down.webp)');
      expect(browser?.body?.includes('Automatic repair stopped.')).toBe(stopped);
      if (stopped)
        expect(browser?.body).toMatch(replay ? /HTTP 503.*abcdabcd/ : /HTTP 503.*README/);
      expect(form.statusSummary?.find((r) => r.label === 'Runtime smoke')?.status).toBe('fail');
      expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({
        default: 'reject',
        options: expect.arrayContaining([expect.objectContaining({ value: 'reject' })]),
      });
      const withoutSmoke = gate2VerifyApprovalStep.form!(ctx, { ...detected, runtimeSmoke: null })!;
      expect(withoutSmoke.fields.find((f) => f.id === 'decision')).toMatchObject({
        default: 'reject',
      });
    },
  );

  it.each([
    ['alone', null],
    ['security', 'Security review output was unreadable.'],
    ['peer', 'Peer review omitted checks for enabled dimensions: Data Integrity (data-integrity).'],
  ] as const)('names the partial reviewer and keeps other reasons (%s)', async (source, other) => {
    const issue =
      'Reviewer "operational-reviewer" returned a partial report. Some findings may be missing.';
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08c-code-review'
          ? {
              output: {
                reviewed: true,
                reviewIncomplete: true,
                blocking: false,
                partialReviewers: ['operational-reviewer'],
                ...(other
                  ? { [source]: { findings: [{ severity: 'medium', issue: other }] } }
                  : {}),
                extraLenses: [
                  {
                    id: 'operational-reviewer',
                    verdict: 'DISCUSS',
                    findings: [{ severity: 'medium', issue }],
                  },
                ],
              },
            }
          : null,
    );
    const form = gate2VerifyApprovalStep.form!(ctx, await gate2VerifyApprovalStep.detect!(ctx))!;
    const row = form.statusSummary?.find((r) => r.label === 'Code review');
    expect(row?.body).toContain(issue);
    expect(row?.detail).toContain('partial report from operational-reviewer');
    if (other) {
      expect(row?.body).toContain(other);
      expect(row?.detail).toContain('unreadable or omitted required dimension checks');
    }
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'reject' });
  });

  it('renders omitted dimension checks from stored 08c output as incomplete with neutral copy', async () => {
    const issue =
      'Peer review omitted checks for enabled dimensions: Data Integrity (data-integrity) — review did not complete; re-run code review.';
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify') {
          return {
            output: {
              test: passedRun,
              lint: passedRun,
              typecheck: passedRun,
              passed: true,
              runtimeSmoke: null,
            },
          };
        }
        if (selectorId(id) === '08c-code-review') {
          return {
            output: {
              reviewed: true,
              blocking: false,
              reviewIncomplete: true,
              peer: {
                verdict: 'DISCUSS',
                findings: [{ severity: 'medium', issue }],
                positives: [],
                checks: [{ dimension: 'security', status: 'pass', note: 'Checked' }],
              },
              security: { verdict: 'SECURE', findings: [] },
              extraLenses: [],
            },
          };
        }
        return null;
      },
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    expect(detected.codeReview?.reviewIncomplete).toBe(true);
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    const row = form.statusSummary?.find((r) => r.label === 'Code review');
    expect(row).toMatchObject({
      status: 'warn',
      statusLabel: 'INCOMPLETE',
      defaultOpen: true,
      detail:
        "a review did not complete — a reviewer's output was unreadable or omitted required dimension checks; read the findings (peer DISCUSS, security SECURE)",
    });
    expect(row?.body).toContain(issue);
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'reject' });
  });

  it('detects and renders sensitive paths through the real attention loader', async () => {
    const actual =
      await vi.importActual<typeof import('./_gate-attention.js')>('./_gate-attention.js');
    vi.mocked(loadGateAttention).mockImplementationOnce(actual.loadGateAttention);
    m.readChangedFiles.mockResolvedValue(['.github/workflows/ci.yml', 'db/migrations/1.sql']);
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '01-worktree-setup'
          ? { output: { worktreePath: '/task', baseBranch: 'main' } }
          : selectorId(id) === '08-phase-5-verify'
            ? {
                output: {
                  test: passedRun,
                  lint: passedRun,
                  typecheck: passedRun,
                  passed: true,
                  runtimeSmoke: null,
                },
              }
            : null,
    );
    const context = {
      taskId: 'task-1',
      workspacePath: '/task',
      repoPath: '/task',
      round: 0,
      db: {
        query: { tasks: { findFirst: async () => ({ repositoryId: null }) } },
        select: noEvents(),
      },
      logger: { info: vi.fn(), warn: vi.fn() },
    } as never;
    const detected = await gate2VerifyApprovalStep.detect!(context);
    expect(detected.sensitivePaths?.groups).toEqual([
      { category: 'CI workflows', files: ['.github/workflows/ci.yml'] },
      { category: 'Database migrations', files: ['db/migrations/1.sql'] },
    ]);
    expect(m.readChangedFiles).toHaveBeenCalledWith('/task', 'main');
    const row = gate2VerifyApprovalStep.form!(context, detected)!.statusSummary?.find(
      (r) => r.label === 'Sensitive paths',
    );
    expect(row?.body).toContain('.github/workflows/ci.yml');
    expect(row?.statusLabel).toBe('ATTENTION');
  });

  it.each(['done', 'skipped audit', 'reset review', 'no row'])(
    'detects pinned physical producers through the actual loader: %s',
    async (state) => {
      const taskId = 'aaaaaaaa-0000-4000-8000-000000000001';
      const pin = rolePin();
      const plan = pin.derivedRunPlan as DerivedRunPlanV2;
      const auditId = 'module.example.audit';
      const change = { replace: AUDIT, with: auditId };
      plan.overlay.changes.push(change);
      plan.composableEntries.push({
        stepId: auditId,
        label: 'Audit',
        group: 'review',
        dispatchesCli: true,
        requires: [],
        provides: ['code-audit'],
        replaces: [AUDIT],
        outputContract: CODE_AUDIT_OUTPUT_CONTRACT,
      });
      for (const c of plan.candidates) {
        c.outcomes.push({
          operationIndex: 1,
          change,
          outcome: 'applied',
          reason: 'change-applied',
        });
        (c.stepIds as string[]).splice(c.stepIds.indexOf(AUDIT), 1, auditId);
        c.roleBindings[AUDIT] = {
          stepId: auditId,
          outputContract: CODE_AUDIT_OUTPUT_CONTRACT,
        };
      }
      const fake = createFakeDb({
        tasks: schema.tasks,
        taskSteps: schema.taskSteps,
        reviewFindings: schema.reviewFindings,
        taskEvents: schema.taskEvents,
      });
      fake.insert(schema.tasks, { id: taskId, ...pin });
      if (state !== 'no row')
        fake.insert(schema.taskSteps, {
          taskId,
          stepId: PRODUCER,
          round: 1,
          status: 'done',
          output: {
            reviewed: true,
            peer: {
              verdict: 'REQUEST_CHANGES',
              findings: [{ severity: 'high', issue: 'actual replacement finding', path: 'a.ts' }],
              positives: [],
            },
            security: { verdict: 'SAFE', findings: [] },
            extraLenses: [],
            blocking: true,
            reviewIncomplete: false,
            advisoryVerdict: false,
            coverage: null,
            refutedCount: 0,
            counts: { peer: 1, securityCriticalHigh: 0 },
            recurringNote: '',
          },
        });
      if (state !== 'no row')
        fake.insert(schema.taskSteps, {
          taskId,
          stepId: auditId,
          round: 1,
          status: 'done',
          output: {
            audited: true,
            findings: [{ severity: 'low', issue: 'actual audit observation' }],
            coverage: null,
          },
        });
      if (state === 'skipped audit')
        fake.insert(schema.taskSteps, {
          taskId,
          stepId: auditId,
          round: 2,
          status: 'skipped',
          output: null,
        });
      if (state === 'reset review')
        fake.insert(schema.taskSteps, {
          taskId,
          stepId: PRODUCER,
          round: 2,
          status: 'pending',
          output: null,
        });
      const actual = await vi.importActual<typeof import('../onboarding/_helpers.js')>(
        '../onboarding/_helpers.js',
      );
      m.loadPreviousStepOutput.mockImplementation(actual.loadPreviousStepOutput);
      m.loadPreviousStepOutput.mockClear();
      const detected = await gate2VerifyApprovalStep.detect!({
        taskId,
        repoPath: '/repos/u/r',
        logger: { info: vi.fn(), warn: vi.fn() },
        db: fake.db,
        round: 1,
      } as never);
      expect(m.loadPreviousStepOutput).toHaveBeenCalledWith(fake.db, taskId, {
        role: STEP_ROLES.codeReview,
      });
      expect(m.loadPreviousStepOutput).toHaveBeenCalledWith(fake.db, taskId, {
        role: STEP_ROLES.codeAudit,
      });
      if (state === 'reset review' || state === 'no row') expect(detected.codeReview).toBeNull();
      else {
        expect(detected.codeReview?.blocking).toBe(true);
        expect(detected.codeReview?.peerFindings.join(' ')).toContain('actual replacement finding');
      }
      if (state === 'skipped audit' || state === 'no row') expect(detected.codeAudit).toBeNull();
      else expect(detected.codeAudit?.findings.join(' ')).toContain('actual audit observation');
      if (state !== 'done') {
        // Isolate these rows' approval effect from the deliberately blocking review and absent 08.
        const form = gate2VerifyApprovalStep.form!({} as never, {
          ...detected,
          allPassed: true,
          verify: { test: passedRun, lint: passedRun, typecheck: passedRun },
          codeReview: state === 'skipped audit' ? null : detected.codeReview,
        })!;
        expect(JSON.stringify(form.statusSummary)).not.toContain('INCOMPLETE');
        expect(JSON.stringify(form.statusSummary)).not.toContain('unreviewed');
        expect((form.fields.find((f) => f.id === 'decision') as { default?: string }).default).toBe(
          'approve',
        );
      }
    },
  );

  it('limits rerun evidence to the latest 12 completed step rows', async () => {
    const taskId = 'aaaaaaaa-0000-4000-8000-000000000001';
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
    });
    fake.insert(schema.tasks, { id: taskId });
    stored(passedRun, passedRun);
    for (let round = 0; round <= 12; round++)
      fake.insert(schema.taskSteps, {
        taskId,
        stepId: '08-phase-5-verify',
        round,
        status: 'done',
        output: { testReruns: [{ classification: 'not-rerun', reason: 'unreadable' }] },
      });
    const context = { ...(ctx as object), taskId, db: fake.db, round: 12 } as never;
    const detected = await gate2VerifyApprovalStep.detect!(context);
    const form = gate2VerifyApprovalStep.form!(context, detected)!;
    const rows = form.statusSummary?.filter((row) => row.statusLabel === 'NOT RERUN');
    expect(rows).toHaveLength(12);
    expect(rows?.[0]?.label).toContain('round 12 ');
    expect(rows?.at(-1)?.label).toContain('round 1 ');
  });

  it('shows both failure rerun outputs and elapsed time at gate 2 without changing approval', async () => {
    const taskId = 'aaaaaaaa-0000-4000-8000-000000000001';
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
    });
    fake.insert(schema.tasks, { id: taskId });
    stored(passedRun, passedRun);
    fake.insert(schema.taskSteps, {
      taskId,
      stepId: '08-phase-5-verify',
      round: 0,
      status: 'done',
      output: {
        testReruns: [
          {
            classification: 'flaky',
            ids: ['test_a.py::test_case'],
            framework: 'pytest',
            firstOutput: 'first assertion',
            rerunOutput: 'second passed',
            durationMs: 37,
          },
          {
            classification: 'inconclusive',
            framework: 'pytest',
            reason: 'The rerun reported no test results.',
            ids: ['test_b'],
            durationMs: 14,
            firstOutput: 'failed',
            rerunOutput: 'unknown flag',
          },
          { classification: 'inconclusive', framework: 'jest', reason: 'Bail was enabled.' },
        ],
      },
    });
    const context = { ...(ctx as object), taskId, db: fake.db } as never;
    const detected = await gate2VerifyApprovalStep.detect!(context);
    const form = gate2VerifyApprovalStep.form!(context, detected)!;
    const row = form.statusSummary?.find((r) => r.statusLabel === 'FLAKY');
    const unclear = form.statusSummary?.filter((row) => row.statusLabel === 'INCONCLUSIVE');
    expect(unclear?.[0]?.detail).toContain('The rerun reported no test results.');
    expect(unclear?.[0]?.body).toContain('unknown flag');
    expect(unclear?.[1]?.detail).toContain('Bail was enabled.');
    expect(row?.body).toContain('first assertion');
    expect(row?.body).toContain('second passed');
    expect(JSON.stringify(row)).toContain('37 ms');
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'approve' });
  });

  it('keeps deletion reasons from every completed 08b round, even outside the rerun window', async () => {
    const taskId = 'aaaaaaaa-0000-4000-8000-000000000001';
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
    });
    fake.insert(schema.tasks, { id: taskId });
    const stepId = '08b-test-management';
    const output = {
      action: 'manage',
      testsDeleted: [],
      testsUpdated: ['a.test.ts'],
      testsCreated: [],
      testsPassed: true,
    };
    const iterations = (notes: string) => [
      { applyOutput: { ...output, notes } },
      { applyOutput: { ...output, notes: 'later pass' } },
    ];
    for (let round = 0; round <= 14; round++)
      fake.insert(schema.taskSteps, {
        taskId,
        stepId,
        round,
        status: round === 5 ? 'pending' : 'done',
        output,
        iterations: iterations('removed duplicate case ' + round + '.'),
      });
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) =>
      selectorId(id) === stepId
        ? { round: 13, output, iterations: iterations('removed duplicate case 13.') }
        : null,
    );
    const context = { ...(ctx as object), taskId, db: fake.db, round: 13 } as never;
    const detected = await gate2VerifyApprovalStep.detect!(context);
    const form = gate2VerifyApprovalStep.form!(context, detected)!;
    const notes = form.statusSummary?.find((row) => row.label === 'Test management')?.body;
    for (let round = 0; round <= 14; round++)
      expect(notes?.split('removed duplicate case ' + round + '.')).toHaveLength(
        round === 5 || round === 14 ? 1 : 2,
      );
  });

  it('includes the omission line and separators in the tester note limit', () => {
    expect(TESTER_NOTES_LIMIT).toBe(6000);
    const notes = ['old'.repeat(12), 'middle', 'newest'];
    const expected = '(1 earlier tester note omitted)\n\nmiddle\n\nnewest';
    expect(boundedTesterNotes(notes, expected.length)).toBe(expected);
    expect(boundedTesterNotes(notes, expected.length - 1)).toBe(
      '(2 earlier tester notes omitted)\n\nnewest',
    );
  });

  it('keeps the newest whole tester notes and counts omissions inside the gate budget', async () => {
    const output = { action: 'manage', testsPassed: true };
    const iterations = Array.from({ length: 12 }, (_, i) => ({
      applyOutput: { ...output, notes: `reason ${i}.`.padEnd(550, 'x') },
    }));
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) =>
      selectorId(id) === '08b-test-management' ? { output, iterations } : null,
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const notes = detected.testManagement?.testerNotes;
    expect(notes?.length).toBeLessThanOrEqual(6000);
    expect(notes).toContain('2 earlier tester notes omitted');
    expect(notes).not.toContain('reason 1.');
    expect(notes).toContain('reason 2.');
    expect(notes).toMatch(/reason 11\.x+$/);
  });

  it('shows a written deletion reason even after a later tester pass', async () => {
    const output = {
      action: 'manage',
      testsDeleted: ['old.test.ts'],
      testsCreated: [],
      testsUpdated: ['new.test.ts'],
      testsPassed: true,
      notes: 'fixed setup',
    };
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) =>
      selectorId(id) === '08b-test-management'
        ? {
            output,
            iterations: [
              {
                applyOutput: {
                  ...output,
                  notes: 'Deleted old.test.ts because the approved spec removed login.',
                },
              },
              { applyOutput: output },
            ],
          }
        : null,
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    expect(form.statusSummary?.find((r) => r.label === 'Test management')?.body).toContain(
      'Deleted old.test.ts because the approved spec removed login.',
    );
  });

  it.each([
    [null, [], true, 'warn', 'reject'],
    [true, ['a.test.ts'], true, 'warn', 'reject'],
    [false, ['a.test.ts'], true, 'fail', 'reject'],
    [null, ['a.test.ts'], true, 'warn', 'reject'],
    [true, ['a.test.ts'], false, 'pass', 'approve'],
  ] as const)(
    'holds approval for an unreadable test report even if the known tests passed (%#)',
    async (testsPassed, testsCreated, incomplete, status, decision) => {
      const output = {
        action: 'manage',
        testsCreated,
        testsUpdated: [],
        testsDeleted: [],
        testsPassed,
        ...(incomplete ? { incomplete } : {}),
      };
      m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
        if (selectorId(id) === '08b-test-management') return { output };
        if (selectorId(id) === '08-phase-5-verify')
          return {
            output: { test: passedRun, lint: passedRun, typecheck: passedRun, passed: true },
          };
        return null;
      });
      const detected = await gate2VerifyApprovalStep.detect!(ctx);
      const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
      const row = form.statusSummary?.find((r) => r.label === 'Test management');
      expect(row).toMatchObject({
        status,
        statusLabel: testsPassed === false ? 'FAIL' : incomplete ? 'INCOMPLETE' : 'PASS',
        detail: expect.stringContaining(
          incomplete ? 'The test report could not be read.' : 'related tests PASS',
        ),
      });
      expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: decision });
    },
  );

  it.each([
    { incomplete: true, truncated: false },
    { incomplete: true, truncated: true },
    { incomplete: false, truncated: false },
  ])('audit readability at gate 2 with %j', async ({ incomplete, truncated }) => {
    const coverage = { listed: 1, total: truncated ? 2 : 1, truncated };
    const output = { audited: true, findings: [], coverage, ...(incomplete ? { incomplete } : {}) };
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
      if (selectorId(id) === STEP_ROLES.codeAudit) return { output, outputCompatible: true };
      if (selectorId(id) === '08-phase-5-verify')
        return { output: { test: passedRun, lint: passedRun, typecheck: passedRun, passed: true } };
      return null;
    });
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    const row = form.statusSummary?.find((r) => r.label === 'Code audit (broad)');
    if (incomplete) {
      expect(row?.statusLabel).toBe('INCOMPLETE');
      expect(row?.status).toBe('warn');
      expect(row?.detail).toContain('The audit reply could not be read. Retry the audit step.');
      expect(row?.detail).not.toContain('contract');
      expect(detected.codeAudit?.incomplete).toBe(true);
    } else {
      expect(row).toBeUndefined();
    }
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({
      default: incomplete ? 'reject' : 'approve',
    });
  });

  it('counts the findings a partial audit reply recovered instead of calling it unreadable', async () => {
    const output = {
      audited: true,
      incomplete: true,
      findings: [{ severity: 'high', path: 'src/a.ts', issue: 'drops the row' }],
      coverage: { listed: 1, total: 1, truncated: false },
    };
    m.loadPreviousStepOutput.mockImplementation(async (_db, _task, id: StepSelector) => {
      if (selectorId(id) === STEP_ROLES.codeAudit) return { output, outputCompatible: true };
      if (selectorId(id) === '08-phase-5-verify')
        return { output: { test: passedRun, lint: passedRun, typecheck: passedRun, passed: true } };
      return null;
    });
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
    const row = form.statusSummary?.find((r) => r.label === 'Code audit (broad)');
    expect(row?.statusLabel).toBe('INCOMPLETE');
    expect(row?.detail).toBe(
      '1 finding(s) recovered from a partial audit reply. Retry the audit step for a complete report.',
    );
    expect(row?.body).toContain('drops the row');
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'reject' });
  });

  it.each(['08c-code-review', '08c2-code-audit'])(
    'shows malformed replacement %s as incomplete without a default approval',
    async (role) => {
      m.loadPreviousStepOutput.mockImplementation(
        async (_db: unknown, _task: unknown, id: StepSelector) =>
          selectorId(id) === '08-phase-5-verify'
            ? {
                output: {
                  test: passedRun,
                  lint: passedRun,
                  typecheck: passedRun,
                  passed: true,
                  runtimeSmoke: null,
                },
              }
            : selectorId(id) === role
              ? {
                  output: { reviewed: true, audited: true, peer: { findings: 'malformed' } },
                  outputCompatible: false,
                  stepId: 'module.example.review',
                }
              : null,
      );
      const detected = await gate2VerifyApprovalStep.detect!(ctx);
      const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
      expect((form.fields.find((f) => f.id === 'decision') as { default?: string })?.default).toBe(
        'reject',
      );
      expect(JSON.stringify(form.statusSummary)).toContain(
        role === '08c-code-review' ? 'a review did not complete' : 'INCOMPLETE',
      );
      if (role === STEP_ROLES.codeAudit) {
        const row = form.statusSummary?.find((r) => r.label === 'Code audit (broad)');
        expect(row?.detail).toBe('The stored audit output did not match its contract.');
      }
    },
  );

  it('flags a slot 08 found no runner for only when configs were declined', async () => {
    const withDetect = (detect: Record<string, unknown>) =>
      m.loadPreviousStepOutput.mockImplementation(
        async (_db: unknown, _task: unknown, id: StepSelector) =>
          selectorId(id) === '08-phase-5-verify'
            ? { detect, output: { lint: passedRun, passed: true, runtimeSmoke: null } }
            : null,
      );
    const slots = { test: { label: 't' }, lint: { label: 'l' }, typecheck: { label: 'c' } };
    const declinedConfigs = ['sub/phpunit.xml'];
    withDetect({ ...slots, test: null, declinedConfigs });
    const flagged = await gate2VerifyApprovalStep.detect!(ctx);
    expect(flagged.slotWithoutRunner).toBe(true);
    expect(flagged.declinedConfigs).toEqual(declinedConfigs);
    withDetect({ ...slots, declinedConfigs });
    expect((await gate2VerifyApprovalStep.detect!(ctx)).slotWithoutRunner).toBeUndefined();
    withDetect({ ...slots, test: null });
    expect((await gate2VerifyApprovalStep.detect!(ctx)).slotWithoutRunner).toBeUndefined();
  });

  it('does not count a slot turned off on purpose as one with no runner', async () => {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? {
              detect: {
                test: null,
                lint: { label: 'l' },
                typecheck: { label: 'c' },
                declinedConfigs: ['sub/phpunit.xml'],
                offSlots: ['test'],
              },
              output: { lint: passedRun, passed: true, runtimeSmoke: null },
            }
          : null,
    );
    const d = await gate2VerifyApprovalStep.detect!(ctx);
    expect(d.slotWithoutRunner).toBeUndefined();
    expect(d.offSlots).toEqual(['test']);
    const labels = (gate2VerifyApprovalStep.form!(ctx, d)!.statusSummary ?? []).map((r) => r.label);
    expect(labels).not.toContain('Tooling below the root');
  });

  it('reads the declared and turned-off slots from 08, and nothing when there are none', async () => {
    const withDetect = (detect: Record<string, unknown>) =>
      m.loadPreviousStepOutput.mockImplementation(
        async (_db: unknown, _task: unknown, id: StepSelector) =>
          selectorId(id) === '08-phase-5-verify'
            ? { detect, output: { lint: passedRun, passed: true, runtimeSmoke: null } }
            : null,
      );
    withDetect({
      test: { label: 'make test', source: 'declared' },
      lint: { label: 'l' },
      typecheck: null,
      offSlots: ['typecheck', 'bogus'],
    });
    const found = await gate2VerifyApprovalStep.detect!(ctx);
    expect(found.declaredSlots).toEqual(['test']);
    expect(found.offSlots).toEqual(['typecheck']);
    withDetect({ test: { label: 't' }, lint: { label: 'l' }, typecheck: null });
    const plain = await gate2VerifyApprovalStep.detect!(ctx);
    expect('declaredSlots' in plain).toBe(false);
    expect('offSlots' in plain).toBe(false);
  });

  it('C1: detects durable check staleness and shares the House rules tree read', async () => {
    const taskId = 'c1000000-0000-4000-8000-000000000001';
    const stepRow = 'c1000000-0000-4000-8000-000000000002';
    const fake = createFakeDb({
      tasks: schema.tasks,
      taskSteps: schema.taskSteps,
      taskEvents: schema.taskEvents,
    });
    fake.insert(schema.tasks, { id: taskId, type: 'workflow', status: 'running' });
    fake.insert(schema.taskSteps, {
      id: stepRow,
      taskId,
      stepId: '08c-code-review',
      status: 'done',
      round: 0,
      rerunGeneration: 0,
    });
    fake.insert(schema.taskEvents, {
      taskId,
      taskStepId: stepRow,
      eventType: VERIFICATION_TREE_EVENT,
      payload: {
        version: 1,
        phase: 'completed',
        stepId: '08c-code-review',
        round: 0,
        rerunGeneration: 0,
        iteration: 0,
        changeFingerprint: 'tree-A',
        readAt: new Date().toISOString(),
      },
    });
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? { output: { test: passedRun, lint: passedRun, typecheck: passedRun, passed: true } }
          : selectorId(id) === '01-worktree-setup'
            ? { output: { worktreePath: '/unread-test-tree' } }
            : null,
    );
    m.changeFingerprint.mockResolvedValue('tree-B');
    m.loadGateHouseRules.mockImplementation(async (_db, _task, options) => {
      await options.currentFingerprint();
      return null;
    });
    const context = { ...(ctx as object), taskId, db: fake.db } as never;
    const detected = await gate2VerifyApprovalStep.detect!(context);
    const form = gate2VerifyApprovalStep.form!(context, detected)!;
    expect(form.statusSummary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Check tree: 08c-code-review',
          statusLabel: 'STALE SINCE CHECK',
        }),
      ]),
    );
    expect(m.changeFingerprint).toHaveBeenCalledTimes(1);
    expect(form.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'approve' });
  });

  it('reads the house rules of the task into the payload, and nothing when it has none', async () => {
    stored({ ran: true, passed: true, command: 'pnpm run lint', output: '' });
    expect((await gate2VerifyApprovalStep.detect!(ctx)).houseRules).toBeNull();

    const rules = {
      mode: 'review',
      entries: [{ shortId: '42ac658a', title: 'No inline SVGs', why: { scope: 'always' } }],
      omitted: [],
      violations: [],
      conflicts: [],
    };
    m.loadGateHouseRules.mockResolvedValue(rules);
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    expect(m.loadGateHouseRules).toHaveBeenLastCalledWith(
      (ctx as { db: unknown }).db,
      (ctx as { taskId: string }).taskId,
      { withCodeReview: true, consumer: ctx, currentFingerprint: expect.any(Function) },
    );
    expect(detected.houseRules).toEqual(rules);
    expect(
      (gate2VerifyApprovalStep.form!(ctx, detected)!.statusSummary ?? []).map((r) => r.label),
    ).toContain('House rules');
  });

  it('hands the loader the change of the task worktree as it is now, read only when it is asked for', async () => {
    const digest = 'f'.repeat(64);
    m.changeFingerprint.mockResolvedValue(digest);
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify')
          return { output: { passed: true, runtimeSmoke: null } };
        if (selectorId(id) === '01-worktree-setup') {
          return { output: { worktreePath: '/repos/u/r/.haive/worktrees/t', baseBranch: 'main' } };
        }
        return null;
      },
    );
    await gate2VerifyApprovalStep.detect!(ctx);
    expect(m.changeFingerprint).not.toHaveBeenCalled();
    const options = m.loadGateHouseRules.mock.calls.at(-1)![2] as {
      currentFingerprint: () => Promise<string | null>;
    };
    expect(await options.currentFingerprint()).toBe(digest);
    expect(m.changeFingerprint).toHaveBeenCalledWith(
      '/repos/u/r/.haive/worktrees/t',
      'main',
      undefined,
      { signal: (ctx as { signal?: AbortSignal }).signal },
    );
  });

  it('has no fingerprint of the change to offer when 01-worktree-setup made no worktree', async () => {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? { output: { passed: true, runtimeSmoke: null } }
          : null,
    );
    await gate2VerifyApprovalStep.detect!(ctx);
    const options = m.loadGateHouseRules.mock.calls.at(-1)![2] as {
      currentFingerprint: () => Promise<string | null>;
    };
    expect(await options.currentFingerprint()).toBeNull();
    expect(m.changeFingerprint).not.toHaveBeenCalled();
  });

  it('records the reviewer persona check and explicitly discloses root mode', async () => {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify')
          return { output: { passed: true, runtimeSmoke: null } };
        if (selectorId(id) === '01-worktree-setup') {
          return {
            output: { worktreePath: '/nonexistent/haive-no-such-worktree', baseBranch: 'main' },
          };
        }
        return null;
      },
    );
    // A tree git cannot read has no fork point: the gate says it did not check, and does not fail.
    expect((await gate2VerifyApprovalStep.detect!(ctx)).reviewerPersonas).toEqual({
      state: 'unknown',
    });

    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? { output: { passed: true, runtimeSmoke: null } }
          : null,
    );
    expect((await gate2VerifyApprovalStep.detect!(ctx)).reviewerPersonas).toEqual({
      state: 'unknown',
      reason: 'root-mode',
    });
  });

  it('names the rule on a peer finding that carries one, and writes the others as it always did', async () => {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) => {
        if (selectorId(id) === '08-phase-5-verify') {
          return { output: { test: passedRun, passed: true, runtimeSmoke: null } };
        }
        if (selectorId(id) !== '08c-code-review') return null;
        return {
          output: {
            reviewed: true,
            blocking: true,
            peer: {
              verdict: 'REQUEST_CHANGES',
              findings: [
                {
                  severity: 'high',
                  path: 'templates/node.tpl.php',
                  lines: '12-12',
                  issue: 'inline svg in a template',
                  fix: 'move it',
                  rule: '42ac658a',
                },
                { severity: 'low', path: 'src/a.php', lines: '3-3', issue: 'a naming nit' },
                { severity: 'high', path: 'src/b.php', issue: 'no lines', rule: 'deadbeef' },
              ],
              positives: [],
            },
            security: { verdict: 'SECURE', findings: [] },
          },
        };
      },
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    expect(detected.codeReview?.peerFindings).toEqual([
      '[high] templates/node.tpl.php:12-12 (rule 42ac658a) inline svg in a template → move it',
      '[low] src/a.php:3-3 a naming nit',
      '[high] src/b.php (rule deadbeef) no lines',
    ]);
  });

  it('carries the scope and the note of a check through to the gate row', async () => {
    stored({
      ran: true,
      passed: true,
      command: 'vendor/bin/phpcs',
      output: '35 pre-existing violation(s) elsewhere predate this change — not blocking.',
      scope: { blocking: 0, preExisting: 35 },
      note: 'a note',
    });

    const detected = await gate2VerifyApprovalStep.detect!(ctx);

    expect(detected.verify.lint).toEqual({
      ran: true,
      passed: true,
      output: '35 pre-existing violation(s) elsewhere predate this change — not blocking.',
      scope: { blocking: 0, preExisting: 35 },
      note: 'a note',
    });
    const lint = (gate2VerifyApprovalStep.form!(ctx, detected)!.statusSummary ?? []).find(
      (r) => r.label === 'Lint',
    );
    expect(lint?.status).toBe('warn');
  });

  it('reads an output stored before the scope existed as the three fields it always carried', async () => {
    stored({ ran: true, passed: false, command: 'vendor/bin/phpcs', output: 'raw report' });

    const detected = await gate2VerifyApprovalStep.detect!(ctx);

    expect(detected.verify.lint).toEqual({ ran: true, passed: false, output: 'raw report' });
  });

  it.each([null, true])(
    'reads a stored 403 with passed:%s as an uncertain gate row',
    async (passed) => {
      m.loadPreviousStepOutput.mockImplementation(
        async (_db: unknown, _task: unknown, id: StepSelector) =>
          selectorId(id) === '08-phase-5-verify'
            ? {
                output: {
                  test: passedRun,
                  passed: true,
                  runtimeSmoke: {
                    ran: true,
                    passed,
                    httpStatus: 403,
                    url: 'https://app.ddev.site',
                    errorExcerpt: 'Access denied',
                  },
                },
              }
            : null,
      );
      const detected = await gate2VerifyApprovalStep.detect!(ctx);
      expect(detected.runtimeSmoke?.passed).toBe(passed);
      const form = gate2VerifyApprovalStep.form!(ctx, detected)!;
      expect(form.statusSummary?.find((r) => r.label === 'Runtime smoke')).toMatchObject({
        status: 'warn',
        statusLabel: 'UNSURE',
      });
    },
  );

  it('drops a scope that is not two counts, rather than rendering it', async () => {
    stored({ ran: true, passed: true, output: '', scope: { blocking: 'none', preExisting: 4 } });

    const detected = await gate2VerifyApprovalStep.detect!(ctx);

    expect(detected.verify.lint).toEqual({ ran: true, passed: true, output: '' });
  });

  it('carries a check that could not run through to a NOT RUN row, and does not default to approve', async () => {
    const note = 'vendor/bin/phpcs not found — lint not run';
    stored(
      { ran: false, passed: false, command: 'vendor/bin/phpcs', output: note, note },
      passedRun,
    );

    const detected = await gate2VerifyApprovalStep.detect!(ctx);

    expect(detected.verify.lint).toEqual({ ran: false, passed: false, output: note, note });
    const schema = gate2VerifyApprovalStep.form!(ctx, detected)!;
    expect((schema.statusSummary ?? []).find((r) => r.label === 'Lint')).toMatchObject({
      status: 'warn',
      statusLabel: 'NOT RUN',
      detail: note,
    });
    expect(schema.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'reject' });
  });

  it('renders a skipped check stored before notes existed exactly as it always did', async () => {
    stored(skipped, passedRun);

    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const schema = gate2VerifyApprovalStep.form!(ctx, detected)!;

    expect(schema.statusSummary?.filter((row) => row.label !== 'Reviewer personas')).toEqual([
      { label: 'Tests', status: 'pass' },
      { label: 'Typecheck', status: 'pass' },
    ]);
    expect(schema.fields.find((f) => f.id === 'decision')).toMatchObject({ default: 'approve' });
  });
});

describe('gate-2 shows a long validator report from both ends', () => {
  const OMISSION = /\[… ([\d,]+) characters? omitted …\]/;
  const HEADING = '## Validator report (excerpt)';
  const FIRST = '## Validation report: FIRST LINE';
  const LAST = 'LAST LINE: nothing else to report';
  const prose = (chars: number): string => {
    const lines = [FIRST];
    let size = FIRST.length + LAST.length + 2;
    while (size < chars) {
      const line = `${lines.length}. requirement ${lines.length} is met by src/app.ts:${lines.length}`;
      lines.push(line);
      size += line.length + 1;
    }
    return [...lines, LAST].join('\n');
  };
  const ctx = {
    taskId: 'task-1',
    repoPath: '/repos/u/r',
    round: 0,
    db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;

  beforeEach(() => {
    m.getTaskEnvTemplate.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.hasWorkspaceEntry.mockReset().mockResolvedValue(false);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    m.loadGateHouseRules.mockReset().mockResolvedValue(null);
    m.changeFingerprint.mockReset().mockResolvedValue(null);
  });

  async function shown(report: string | undefined, reportChars?: number) {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _task: unknown, id: StepSelector) =>
        selectorId(id) === '07b-phase-4-validate'
          ? {
              output: {
                verdict: 'ISSUES_FOUND',
                summary: 'two problems',
                issues: [],
                dimensions: [],
                ...(report === undefined ? {} : { report }),
                ...(reportChars === undefined ? {} : { reportChars }),
              },
              iterations: [],
            }
          : null,
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const row = (gate2VerifyApprovalStep.form!(ctx, detected)!.statusSummary ?? []).find(
      (r) => r.label === 'Implementation validation',
    );
    return { excerpt: detected.validation?.report ?? '', body: row?.body ?? '' };
  }

  async function storedBy07b(llmOutput: string) {
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const { report, reportChars } = await phase4ValidateStep.apply(
      { logger: quiet } as never,
      { detected: {}, formValues: {}, iteration: 0, previousIterations: [], llmOutput } as never,
    );
    return { report, reportChars };
  }

  const omittedOf = (text: string) => {
    const lines = text.split('\n');
    const at = lines.findIndex((line) => OMISSION.test(line));
    return {
      count: Number(OMISSION.exec(lines[at] ?? '')?.[1]?.replaceAll(',', '')),
      head: lines.slice(0, at - 1).join('\n'),
      tail: lines.slice(at + 2).join('\n'),
    };
  };

  it('shows the first and the last line of a report over its limit, and says what it left out', async () => {
    const { excerpt, body } = await shown(prose(12_000));
    const lines = excerpt.split('\n');
    expect(lines[0]).toBe(FIRST);
    expect(lines.at(-1)).toBe(LAST);
    expect(excerpt).toMatch(OMISSION);
    expect(excerpt.length).toBeLessThanOrEqual(8_000 + 100);
    expect(body.endsWith(`${HEADING}\n\n${excerpt}`)).toBe(true);
  });

  it('states in its omission line how many characters of a 40,000-character reply the report leaves out', async () => {
    const reply = prose(40_000);
    const stored = await storedBy07b(reply);
    const { body } = await shown(stored.report, stored.reportChars);
    const section = body.slice(body.indexOf(`${HEADING}\n\n`) + HEADING.length + 2);
    const lines = section.split('\n');
    expect(lines[0]).toBe(FIRST);
    expect(lines.at(-1)).toBe(LAST);
    expect(section.length).toBeLessThanOrEqual(8_000 + 100);
    const { count, head, tail } = omittedOf(section);
    expect(count).toBe(reply.length - head.length - tail.length);
    expect(stored.reportChars).toBe(reply.length);
  });

  it('shows what 07b kept of an 8,000-character reply byte for byte', async () => {
    const reply = prose(8_100).slice(0, 8_000);
    const stored = await storedBy07b(reply);
    expect(stored.report).toBe(reply);
    const { excerpt, body } = await shown(stored.report, stored.reportChars);
    expect(excerpt).toBe(reply);
    expect(body.endsWith(`${HEADING}\n\n${reply}`)).toBe(true);
  });

  it('shows a report that carries its reply length exactly as stored, even a few characters over the limit', async () => {
    const stored = prose(8_100).slice(0, 8_017);
    expect((await shown(stored, 40_014)).excerpt).toBe(stored);
  });

  it('excerpts a report stored without its reply length as before: the last 16,000 characters of a reply', async () => {
    const stored = prose(40_000).slice(-16_000);
    const { excerpt } = await shown(stored);
    expect(excerpt).toBe(excerptDiagnosis(stored, 8_000, false));
    expect(excerpt).toMatch(OMISSION);
    expect(excerpt.length).toBeLessThanOrEqual(8_000 + 100);
  });

  it('cuts a report only once it is over its limit', async () => {
    const text = prose(8_500);
    expect((await shown(text.slice(0, 8_000))).excerpt).toBe(text.slice(0, 8_000));
    expect((await shown(text.slice(0, 8_001))).excerpt).toMatch(OMISSION);
  });

  it.each([
    ['5,000 characters', 5_000],
    ['8,000 characters', 8_000],
  ])('shows a report of %s as stored', async (_name, chars) => {
    const stored = prose(chars + 100).slice(0, chars);
    const { excerpt, body } = await shown(stored);
    expect(excerpt).toBe(stored);
    expect(body.endsWith(`${HEADING}\n\n${stored}`)).toBe(true);
  });

  it('shows a report within its limit byte for byte: trailing blanks, blank runs and escape codes stay', async () => {
    const red = `${String.fromCharCode(27)}[31mfailed${String.fromCharCode(27)}[0m`;
    const stored = `\n  ${FIRST}  \n\n\n\n${red}\t \nrow\t\n${LAST}\n\n`;
    expect((await shown(stored)).excerpt).toBe(stored);
  });

  it('has no report section when 07b stored none', async () => {
    const { excerpt, body } = await shown(undefined);
    expect(excerpt).toBe('');
    expect(body).not.toContain(HEADING);
  });
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('gate-2 says when it cuts a long manual checklist', () => {
  const ran = { ran: true, passed: true, output: '' };
  const INTRO =
    '**Method:** manual\n\n> Verify the checklist below by hand. Approve = all passed; Reject = issues found.\n\n';
  const checklist = (chars: number): string => {
    let text = '## Manual checklist\n';
    for (let n = 1; text.length < chars; n += 1)
      text += `- [ ] ${n}. open /page-${n} and check it\n`;
    return text.slice(0, chars);
  };
  const bodyOf = (checklistMarkdown: string): string => {
    const detected = {
      verify: { test: ran, lint: ran, typecheck: ran },
      allPassed: true,
      validation: null,
      testManagement: null,
      browser: {
        method: 'manual',
        passed: true,
        failures: [],
        visualVerdict: null,
        checklistMarkdown,
        skipped: false,
      },
      codeReview: null,
      codeAudit: null,
      adversarial: null,
      liveBrowser: null,
      runtimeSmoke: null,
    };
    const rows = gate2VerifyApprovalStep.form!({} as never, detected as never)!.statusSummary ?? [];
    return rows.find((r) => r.label === 'Browser testing')?.body ?? '';
  };

  it.each([
    [12_001, '[… 1 more character of the checklist is not shown …]'],
    [13_000, '[… 1,000 more characters of the checklist are not shown …]'],
    [37_250, '[… 25,250 more characters of the checklist are not shown …]'],
  ])('a checklist of %i characters keeps its first 12,000 and ends with: %s', (chars, note) => {
    const text = checklist(chars);
    expect(text).toHaveLength(chars);
    const body = bodyOf(text);
    expect(body.split('\n').at(-1)).toBe(note);
    expect(body.slice(INTRO.length, INTRO.length + 12_000)).toBe(text.slice(0, 12_000));
    expect(body).toHaveLength(INTRO.length + 12_000 + 2 + note.length);
  });

  it.each([300, 11_999, 12_000])('shows a checklist of %i characters byte for byte', (chars) => {
    const text = checklist(chars);
    expect(bodyOf(text)).toBe(`${INTRO}${text}`);
  });

  it('does not split an emoji that straddles the cut', () => {
    const text = `${'a'.repeat(11_999)}\u{1F600}${'b'.repeat(100)}`;
    const body = bodyOf(text);
    expect(body).not.toMatch(LONE_SURROGATE);
    expect(body.split('\n').at(-1)).toBe(
      '[… 102 more characters of the checklist are not shown …]',
    );
  });
});

describe("a person's words cannot open or close a fence", () => {
  const quoted = `see ${UNTRUSTED_CLOSE} then ${UNTRUSTED_OPEN} pasted by the agent`;
  const banners = (t: string): number =>
    t.split(UNTRUSTED_OPEN).length + t.split(UNTRUSTED_CLOSE).length - 2;

  it('at gate 2, at 08d2 and at the escalation gate', () => {
    const gate2 = gate2VerifyApprovalStep.restartLoop!.evaluate({
      decision: 'reject',
      feedback: quoted,
      auditFindings: [],
      runtimeErrors: '',
    } as never)!.diagnosis;
    const qa = formatQaFixDiagnosis([], quoted);
    const directive = buildGateDirectiveDiagnosis(quoted, '');
    for (const text of [gate2, qa, directive]) {
      expect(text).toContain('pasted by the agent');
      expect(banners(text)).toBe(0);
    }
  });
});

describe('gate-2 says when it cuts a check output or the smoke excerpt', () => {
  const ctx = {
    taskId: 'task-1',
    repoPath: '/repos/u/r',
    round: 0,
    db: { query: { tasks: { findFirst: vi.fn(async () => null) } }, select: noEvents() },
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never;
  const green = { ran: true, passed: true, command: 'pnpm run check', output: '' };
  const fence = (t: string): string => ['```', t, '```'].join('\n');

  beforeEach(() => {
    m.getTaskEnvTemplate.mockReset().mockResolvedValue(null);
    m.resolveTaskBrowserView
      .mockReset()
      .mockResolvedValue({ directChosen: false, directAccess: false });
    m.hasWorkspaceEntry.mockReset().mockResolvedValue(false);
    m.resolveScreenshotRoot.mockReset().mockResolvedValue('/repos/u/r');
    m.loadTaskSimilarSites.mockReset().mockResolvedValue({ sites: [], omitted: 0 });
    m.loadUnactedInsights.mockReset().mockResolvedValue({ insights: [], omitted: 0 });
    m.loadGateHouseRules.mockReset().mockResolvedValue(null);
    m.changeFingerprint.mockReset().mockResolvedValue(null);
  });

  const testsRow = async (test: Record<string, unknown>) => {
    m.loadPreviousStepOutput.mockImplementation(
      async (_db: unknown, _t: unknown, id: StepSelector) =>
        selectorId(id) === '08-phase-5-verify'
          ? { output: { test, lint: green, typecheck: green, passed: false, runtimeSmoke: null } }
          : null,
    );
    const detected = await gate2VerifyApprovalStep.detect!(ctx);
    const schema = gate2VerifyApprovalStep.form!(ctx, detected)!;
    return { detected, row: (schema.statusSummary ?? []).find((r) => r.label === 'Tests') };
  };
  const failedRun = (output: string, extra: Record<string, unknown> = {}) => ({
    ran: true,
    passed: false,
    command: 'pnpm test',
    output,
    ...extra,
  });
  const LONG = `FAIL first line\n${'noise line\n'.repeat(950)}Tests: 3 failed`;

  it('keeps the start and the verdict of a long failing run, and says what it left out', async () => {
    expect(LONG.length).toBeGreaterThan(10_000);
    const { row } = await testsRow(failedRun(LONG));
    expect(row?.body).toContain('FAIL first line');
    expect(row?.body).toContain('Tests: 3 failed');
    expect(row?.body).toMatch(/\[… [\d,]+ characters? omitted …\]/);
  });

  it('shows a 3,999 character output byte for byte', async () => {
    const out = `${'x'.repeat(3_998)}!`;
    expect(out).toHaveLength(3_999);
    const { row } = await testsRow(failedRun(out));
    expect(row?.body).toBe(fence(out));
  });

  it('does not cut an already excerpted stored output again', async () => {
    const first = await testsRow(failedRun(LONG));
    const stored = first.detected.verify.test!.output;
    const second = await testsRow(failedRun(stored));
    expect(second.detected.verify.test!.output).toBe(stored);
    expect(second.row?.body).toBe(first.row?.body);
    expect(second.row?.body).toContain('Tests: 3 failed');
  });

  it('keeps the verdict of a check that did not run too', async () => {
    const { row } = await testsRow({ ran: false, note: 'runner missing', output: LONG });
    expect(row?.body).toContain('Tests: 3 failed');
    expect(row?.body).toMatch(/characters? omitted/);
  });

  const smokeBlock = async (errorExcerpt: string): Promise<string> => {
    const detected = {
      codeAudit: null,
      liveBrowser: null,
      runtimeSmoke: { ran: true, passed: false, httpStatus: 500, url: 'u', errorExcerpt },
    };
    const out = await gate2VerifyApprovalStep.apply!(ctx, {
      formValues: { decision: 'reject' },
      detected,
    } as never);
    return out.runtimeErrors;
  };

  it('keeps the head of a long smoke excerpt and says how much it left out', async () => {
    const text = `ERR-HEAD ${'x'.repeat(2_991)}`;
    expect(text).toHaveLength(3_000);
    const block = await smokeBlock(text);
    expect(block).toContain(text.slice(0, 1_200));
    expect(block).not.toContain(text.slice(0, 1_201));
    expect(block).toContain('[… 1,800 more characters of the response excerpt are not shown …]');
  });

  it('shows a smoke excerpt within its budget unchanged', async () => {
    const text = 'y'.repeat(1_200);
    expect(await smokeBlock(text)).toContain(`\n${text}`);
    expect(await smokeBlock(text)).not.toContain('not shown');
  });

  it('does not split an emoji that straddles the smoke cut', async () => {
    const block = await smokeBlock(`${'a'.repeat(1_199)}\u{1F600}${'b'.repeat(100)}`);
    expect(block).not.toMatch(LONE_SURROGATE);
    expect(block).toContain('[… 102 more characters of the response excerpt are not shown …]');
  });

  it('does not split an emoji that straddles the check output cut', async () => {
    for (const lead of ['', 'x']) {
      const { row } = await testsRow(failedRun(`${lead}${'\u{1F600}'.repeat(5_000)}`));
      expect(row?.body).not.toMatch(LONE_SURROGATE);
      expect(row?.body).toMatch(/omitted/);
    }
  });
});

// Captured on the parent before migrating result readers. These snapshots include
// every form byte, the default recommendation and all blocking disclosures.
describe('check-result role compatibility bytes', () => {
  const ids = ['07b-phase-4-validate', '08b-test-management', '08-phase-5-verify'];
  const names = [
    'passed',
    'validation failed',
    'validation incomplete',
    'budget exhausted',
    'verify not run',
    'verify declined',
    'test management skipped',
    'test management not run',
    'test management changed no test',
    'skipped verify row',
    'skipped management row',
    'verify discovery disclosures',
    ...ids.map((id) => `absent ${id}`),
    'fix round',
    ...ids.map((id) => `retry ${id}`),
  ];
  for (const type of ['workflow', 'derived-example'])
    it.each(names)(`${type}: %s`, async (name) => {
      const check = { ran: true, passed: true, command: 'check', output: 'ok' };
      const stored: Record<string, any> = {
        [ids[0]!]: {
          output: {
            verdict: 'VALID',
            summary: 'checked',
            issues: [],
            dimensions: [],
            excludedDimensions: [],
            fixesApplied: [],
            converged: true,
            churnFiles: [],
            report: 'report',
            validatorPasses: 1,
          },
          iterations: [],
        },
        [ids[1]!]: {
          output: {
            action: 'manage',
            testsCreated: ['a.test.ts'],
            testsUpdated: [],
            testsDeleted: [],
            testsPassed: true,
          },
          detect: { primary: 'vitest' },
        },
        [ids[2]!]: {
          output: { test: check, lint: check, typecheck: check, passed: true, runtimeSmoke: null },
          detect: { test: { source: 'declared' }, lint: {}, typecheck: {} },
        },
      };
      if (name === 'validation failed')
        Object.assign(stored[ids[0]!]!.output, {
          verdict: 'ISSUES_FOUND',
          issues: [{ severity: 'high', file: 'a.ts', description: 'broken' }],
        });
      if (name === 'validation incomplete') stored[ids[0]!]!.output.verdict = 'UNPARSEABLE';
      if (name === 'budget exhausted') stored[ids[0]!]!.iterations = [{ exhaustedBudget: true }];
      if (name === 'verify not run' || name === 'verify declined')
        for (const slot of ['test', 'lint', 'typecheck'])
          stored[ids[2]!]!.output[slot] = {
            ...check,
            ran: false,
            passed: false,
            note: name === 'verify declined' ? 'declined by user' : 'no runner',
          };
      if (name === 'test management skipped')
        Object.assign(stored[ids[1]!]!.output, {
          action: 'skip',
          testsPassed: null,
          testsCreated: [],
        });
      if (name === 'test management not run')
        Object.assign(stored[ids[1]!]!.output, {
          testsPassed: null,
          testRun: { ran: false, passed: false, command: 'vitest run a.test.ts', output: 'Killed' },
          degradedNote:
            'vitest run a.test.ts was killed (exit 137, usually out of memory) — not run',
        });
      if (name === 'test management changed no test')
        Object.assign(stored[ids[1]!]!.output, { testsCreated: [], testsPassed: null });
      if (name === 'skipped verify row')
        Object.assign(stored[ids[2]!]!, { status: 'skipped', output: null });
      if (name === 'skipped management row')
        Object.assign(stored[ids[1]!]!, { status: 'skipped', output: null });
      if (name === 'verify discovery disclosures') {
        stored[ids[2]!]!.detect = {
          test: { source: 'declared' },
          lint: null,
          typecheck: null,
          declinedConfigs: ['packages/web/vitest.config.ts'],
          offSlots: ['lint'],
          slotWithoutRunner: true,
        };
        stored[ids[2]!]!.output = {
          ...stored[ids[2]!]!.output,
          test: {
            ran: false,
            passed: false,
            command: 'check',
            output: 'runner unavailable',
            note: 'runner unavailable',
          },
          lint: { ran: false, passed: false, command: null, output: 'skipped' },
          typecheck: { ran: false, passed: false, command: null, output: 'skipped' },
        };
      }
      for (const id of ids) {
        if (name === `absent ${id}`) delete stored[id];
        if (name === `retry ${id}`)
          stored[id] = { status: 'pending', output: null, iterations: [], detect: null };
      }
      m.getTaskEnvTemplate.mockResolvedValue(null);
      m.resolveTaskBrowserView.mockResolvedValue({ directChosen: false, directAccess: false });
      m.hasWorkspaceEntry.mockResolvedValue(false);
      m.resolveScreenshotRoot.mockResolvedValue('/repos/u/r');
      m.loadTaskSimilarSites.mockResolvedValue({ sites: [], omitted: 0 });
      m.loadUnactedInsights.mockResolvedValue({ insights: [], omitted: 0 });
      m.loadGateHouseRules.mockResolvedValue(null);
      m.loadPreviousStepOutput.mockImplementation(async (_db, _task, selector) => {
        const id = selectorId(selector);
        return stored[id]
          ? {
              id: 'row',
              stepId: id,
              round: name === 'fix round' ? 1 : 0,
              status: 'done',
              iterations: [],
              ...stored[id],
            }
          : null;
      });
      const ctx = {
        taskId: 'task',
        round: 1,
        repoPath: '/repos/u/r',
        logger: { info: vi.fn(), warn: vi.fn() },
        db: { query: { tasks: { findFirst: async () => ({ type }) } }, select: noEvents() },
      } as never;
      const detected = await gate2VerifyApprovalStep.detect!(ctx);
      if (name === 'test management not run') {
        expect(detected.testManagement).toMatchObject({ testsPassed: null, notRun: true });
        expect(
          gate2VerifyApprovalStep.form!(ctx, detected)!.fields.find((f) => f.id === 'decision') as {
            default?: string;
          },
        ).toMatchObject({ default: 'reject' });
      }
      if (name === 'test management changed no test') {
        expect(detected.testManagement).toMatchObject({ testsPassed: null });
        expect(detected.testManagement).not.toHaveProperty('notRun');
      }
      const baseline = JSON.stringify({
        detected,
        form: gate2VerifyApprovalStep.form!(ctx, detected),
      });
      expect(baseline).toMatchSnapshot();
      const stepIds = [...ids.filter((id) => name !== `absent ${id}`), '09-gate-2-verify-approval'];
      const nodes = dataPortNodes(stepIds);
      const selection = type === 'workflow' ? 'static' : 'derived';
      const pinnedCtx = {
        ...(ctx as unknown as Record<string, unknown>),
        taskStepId: 'gate-row',
        db: {
          query: {
            tasks: {
              findFirst: async () => ({
                type,
                executionPath: 'full_workflow',
                runListSnapshot: stepIds,
                dataEdgePlan: buildDataEdgePlan(selection, [
                  { executionPath: null, nodes },
                  ...(selection === 'derived'
                    ? [{ executionPath: 'full_workflow' as const, nodes }]
                    : []),
                ]),
              }),
            },
            taskSteps: {
              findFirst: async () => ({ stepId: '09-gate-2-verify-approval', round: 1 }),
            },
          },
          select: noEvents(),
        },
      } as never;
      const pinned = await gate2VerifyApprovalStep.detect!(pinnedCtx);
      expect(
        JSON.stringify({
          detected: pinned,
          form: gate2VerifyApprovalStep.form!(pinnedCtx, pinned),
        }),
      ).toBe(baseline);
    });
});

// Captured at b173bc6c0 before browser/QA reader migration.
describe('browser and QA role compatibility bytes', () => {
  const browserId = '08a-browser-verify';
  const qaId = '08d-adversarial-qa';
  const names = [
    'browser passed',
    'browser failed',
    'browser manual',
    'browser skipped',
    'browser incomplete',
    'browser absent',
    'QA clean',
    'QA incomplete',
    'QA skipped',
    'QA absent',
    ...['critical', 'high', 'medium', 'low', 'nit'].map((s) => `QA ${s}`),
    'fix round',
    'retry browser',
    'retry QA',
  ];
  for (const type of ['workflow', 'derived-example'])
    it.each(names)(`${type}: %s`, async (name) => {
      const check = { ran: true, passed: true, command: 'check', output: 'ok' };
      const stored: Record<string, any> = {
        '08-phase-5-verify': {
          output: { test: check, lint: check, typecheck: check, passed: true },
        },
        [browserId]: {
          output: {
            ran: true,
            method: 'mcp',
            passed: true,
            skipped: false,
            failures: [],
            visualVerdict: 'STYLED',
            checklistMarkdown: null,
            appUrl: 'http://app',
            consoleErrors: [],
            networkErrors: [],
          },
        },
        [qaId]: {
          output: {
            ran: true,
            level: 'poc',
            blocking: false,
            findings: [],
            counts: { critical: 0, high: 0, total: 0 },
            qaIncomplete: false,
            coverage: null,
          },
        },
      };
      if (name === 'browser failed')
        Object.assign(stored[browserId].output, {
          passed: false,
          failures: [{ description: 'broken', evidence: 'screenshot' }],
        });
      if (name === 'browser manual')
        Object.assign(stored[browserId].output, {
          method: 'manual',
          checklistMarkdown: '- [ ] Check login',
        });
      if (name === 'browser incomplete') stored[browserId].output.verificationIncomplete = true;
      if (name === 'browser skipped') stored[browserId] = { status: 'skipped', output: null };
      if (name === 'browser absent') delete stored[browserId];
      if (name === 'QA incomplete') stored[qaId].output.qaIncomplete = true;
      if (name === 'QA skipped') stored[qaId] = { status: 'skipped', output: null };
      if (name === 'QA absent') delete stored[qaId];
      const severity = name.startsWith('QA ') ? name.slice(3) : '';
      if (['critical', 'high', 'medium', 'low', 'nit'].includes(severity))
        Object.assign(stored[qaId].output, {
          findings: [
            {
              severity,
              category: 'auth',
              location: 'a.ts:1',
              impact: 'bypass',
              fix: 'guard',
              verification: 'reproduced',
              fingerprints: ['fp-one', 'fp-two'],
            },
          ],
          blocking: ['critical', 'high'].includes(severity),
          counts: { critical: +(severity === 'critical'), high: +(severity === 'high'), total: 1 },
        });
      if (name === 'retry browser') stored[browserId] = { status: 'pending', output: null };
      if (name === 'retry QA') stored[qaId] = { status: 'pending', output: null };
      m.getTaskEnvTemplate.mockResolvedValue(null);
      m.resolveTaskBrowserView.mockResolvedValue({ directChosen: false, directAccess: false });
      m.hasWorkspaceEntry.mockResolvedValue(false);
      m.resolveScreenshotRoot.mockResolvedValue('/repos/u/r');
      m.loadTaskSimilarSites.mockResolvedValue({ sites: [], omitted: 0 });
      m.loadUnactedInsights.mockResolvedValue({ insights: [], omitted: 0 });
      m.loadGateHouseRules.mockResolvedValue(null);
      m.loadPreviousStepOutput.mockImplementation(async (_db, _task, selector) => {
        const id = selectorId(selector);
        return stored[id]
          ? {
              id: 'row',
              stepId: id,
              round: name === 'fix round' ? 1 : 0,
              status: 'done',
              iterations: [],
              ...stored[id],
            }
          : null;
      });
      const ctx = {
        taskId: 'task',
        round: 1,
        repoPath: '/repos/u/r',
        logger: { info: vi.fn(), warn: vi.fn() },
        db: { query: { tasks: { findFirst: async () => ({ type }) } }, select: noEvents() },
      } as never;
      const render = async (c: typeof ctx) => {
        const detected = await gate2VerifyApprovalStep.detect!(c);
        const qa = await adversarialQaReviewStep.detect!(c);
        return JSON.stringify({
          detected,
          form: gate2VerifyApprovalStep.form!(c, detected),
          qaRuns: await adversarialQaReviewStep.shouldRun!(c),
          qa,
          qaForm: adversarialQaReviewStep.form!(c, qa),
        });
      };
      const baseline = await render(ctx);
      expect(baseline).toMatchSnapshot();
      const ids = [
        '08-phase-5-verify',
        ...[browserId, qaId].filter((id) => stored[id]),
        '08d2-adversarial-qa-review',
        '09-gate-2-verify-approval',
      ];
      const nodes = dataPortNodes(ids);
      const pin = buildDataEdgePlan(type === 'workflow' ? 'static' : 'derived', [
        { executionPath: null, nodes },
        ...(type === 'workflow' ? [] : [{ executionPath: 'full_workflow' as const, nodes }]),
      ]);
      const pinned = {
        ...(ctx as any),
        taskStepId: 'consumer',
        db: {
          query: {
            tasks: {
              findFirst: async () => ({
                type,
                executionPath: 'full_workflow',
                dataEdgePlan: pin,
                runListSnapshot: ids,
              }),
            },
            taskSteps: {
              findFirst: async () => ({ stepId: '09-gate-2-verify-approval', round: 1 }),
            },
          },
          select: noEvents(),
        },
      } as never;
      if (name === 'browser passed') {
        stored[browserId].iterations = [tracePass(0, 'bound pass')];
        const withTrace = await gate2VerifyApprovalStep.detect!(pinned);
        expect(gate2VerifyApprovalStep.form!(pinned, withTrace)?.infoSections?.[0]?.body).toContain(
          'bound pass',
        );
        stored[browserId].iterations = [];
      }
      // Gate 1.5 uses its own consumer node, with exactly the same bound QA.
      const gd = await gate2VerifyApprovalStep.detect!(pinned);
      expect(
        JSON.stringify({ detected: gd, form: gate2VerifyApprovalStep.form!(pinned, gd) }),
      ).toBe(
        JSON.stringify({
          detected: JSON.parse(baseline).detected,
          form: JSON.parse(baseline).form,
        }),
      );
      (pinned as any).db.query.taskSteps.findFirst = async () => ({
        stepId: '08d2-adversarial-qa-review',
        round: 1,
      });
      const qd = await adversarialQaReviewStep.detect!(pinned);
      expect(
        JSON.stringify({
          qaRuns: await adversarialQaReviewStep.shouldRun!(pinned),
          qa: qd,
          qaForm: adversarialQaReviewStep.form!(pinned, qd),
        }),
      ).toBe(
        JSON.stringify({
          qaRuns: JSON.parse(baseline).qaRuns,
          qa: JSON.parse(baseline).qa,
          qaForm: JSON.parse(baseline).qaForm,
        }),
      );
    });
});
