import { stampVerificationStep } from './_verification-stamps.js';
import { CODE_AUDIT_OUTPUT_CONTRACT, type CodeAuditOutput } from '@haive/shared/step-outputs';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { hydrateNoSpecBrief, resolveSpecView } from './_spec-artifact.js';
import { retrievalGuidanceLines } from '../_retrieval-guidance.js';
import { preReportGate } from '../_pre-report-gate.js';
import { REPO_IS_DATA_LINES } from '../_untrusted-repo.js';
import { INVARIANT_CITATION } from '../_invariant-citation.js';
import { hasAnyKey, parseAgentReport } from './_agent-json.js';
import {
  assertReviewableChange,
  changedFilesBlock,
  collectImplementationFiles,
  implementationSupplied,
  fileCoverage,
  NO_CHANGE_SET_FALLBACK,
  type ImplementationFileSet,
} from './_impl-changes.js';
import { INSIGHTS_INSTRUCTION } from './08e-insights-triage.js';
import { coerceReviewSeverity } from '@haive/shared/review';
import { recordReviewFindings } from './_review-findings.js';

// 08c2 — broad code audit (report-only). A single one-shot auditor verifies the
// written code against the spec as broadly as possible — beyond the narrow
// peer/security scope of 08c — and reports every bug, missing piece, ambiguity,
// or wrong implementation relative to the spec. It FIXES nothing and has NO loop
// hook: its findings surface at gate-2 (09) as an advisory section, and a
// developer reject there folds them into the implement diagnosis with a
// validate-then-act instruction (so the implementer acts only on the valid,
// in-scope ones). Out-of-scope observations go to 08e via `## INSIGHTS`. Gated by
// tasks.broad_audit (default on); runs in full_workflow and plan_tasklist.

const AUDIT_TIMEOUT_MS = 30 * 60 * 1000;

interface CodeAuditDetect {
  spec: string;
  implementationFiles: ImplementationFileSet;
}

type AuditFinding = CodeAuditOutput['findings'][number];
type CodeAuditApply = CodeAuditOutput;

const AUDIT_RULES = [
  'You are a broad, independent CODE AUDITOR. Separate narrow reviewers already checked this',
  'change for peer-quality and security; your job is the opposite — verify the WRITTEN code',
  'against the spec as broadly as possible and report ANY point where the code is buggy, has',
  'missing pieces, is ambiguous, or is otherwise wrongly implemented relative to what the spec',
  'requires. Read each changed file in full, and note that the changed-file list names the lines',
  'THIS change wrote: read the rest of a file for context, but judge the change by what it wrote,',
  'and report a defect in code it did not write only where the change reaches it (blast radius,',
  'below). Look beyond the happy path: edge / error cases, missing requirements, partial',
  'implementations, contradictions with the spec, and silently wrong behavior.',
  '',
  'When you need conventions or context, search in this order:',
  ...retrievalGuidanceLines(),
  '',
  'Blast radius — for every symbol whose signature, behavior, or schema this change modifies,',
  'use `rag_search` / grep to find its callers and dependents across the codebase and flag any',
  'the change breaks or adversely affects (stale callers, violated contracts, shared-state or',
  "concurrency effects, backward-compatibility breaks). Stay scoped to the change's connections",
  '— do NOT review unrelated code.',
  '',
  'You are REPORT-ONLY: do NOT edit code and do NOT run git. Emit IN-SCOPE problems (things',
  'wrong with THIS change versus the spec) as findings. Put VALID-but-OUT-OF-SCOPE observations',
  '(improvements unrelated to this task) in the `## INSIGHTS` section instead — never in findings.',
  '',
  'Emit ONE JSON object inside a ```json fenced code block with the shape:',
  '{ "findings": [ { "severity": "critical|high|medium|low", "path": "<file>", "lines": "<start-end>", "issue": "<what is wrong vs the spec>", "fix": "<concrete fix>" } ] }',
  'Reserve critical/high for a defect that would break behaviour, lose data, or expose a',
  'vulnerability. A finding that is real but leaves the code working is medium or low.',
  'If the code faithfully implements the spec, return an empty findings array.',
] as const;

/** The auditor's own report names a findings list; a code/config snippet it quoted as
 *  evidence does not. Without the gate an empty findings array — "the code is clean" —
 *  is what a quoted JSON file parses to. */
const AUDIT_KEYS = ['findings'] as const;

export function parseCodeAuditFindings(raw: unknown): AuditFinding[] {
  return parseCodeAuditReport(raw) ?? [];
}

/** The validated report, or null when the audit reply is unreadable. */
export function parseCodeAuditReport(raw: unknown): AuditFinding[] | null {
  return parseCodeAuditResult(raw)?.findings ?? null;
}

// Gate 2 and fix-attempt scoring both need the recovered findings and whether
// the parser had to repair a reply that may have lost later findings.
export function parseCodeAuditResult(
  raw: unknown,
): { findings: AuditFinding[]; incomplete: boolean } | null {
  // Accept every candidate that names `findings`, a list or not, so a final report whose
  // field is unusable supersedes an earlier clean draft instead of letting it stand in.
  const selected = parseAgentReport(raw, (candidate, repaired) => {
    if (!hasAnyKey(candidate, AUDIT_KEYS)) return null;
    const findings = candidate.findings;
    return { findings: Array.isArray(findings) ? findings : null, repaired };
  });
  // Repair can close a cut list before its first entry. Check after selection so
  // a balanced final report that needed repair still supersedes a clean draft.
  // An unbalanced final report can still leave the draft selected if repair
  // fails to recover an object with a findings key.
  if (!selected || !selected.findings) return null;
  if (!selected.findings.length)
    return selected.repaired ? null : { findings: [], incomplete: false };
  const findings = selected.findings
    .filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
    .map((f) => ({
      // Advisory step: an unrecognised severity lands on medium, never on the
      // blocking tier.
      severity: coerceReviewSeverity(f.severity, 'medium'),
      path: typeof f.path === 'string' ? f.path : undefined,
      lines: typeof f.lines === 'string' ? f.lines : undefined,
      issue: typeof f.issue === 'string' ? f.issue : undefined,
      fix: typeof f.fix === 'string' ? f.fix : undefined,
    }));
  // Keep mixed reports intact when at least one entry can be recorded as a finding.
  const usableCount = findings.filter((f) => f.issue?.trim()).length;
  if (!usableCount) return null;
  return {
    findings,
    incomplete: selected.repaired || usableCount !== selected.findings.length,
  };
}

export const codeAuditStep: StepDefinition<CodeAuditDetect, CodeAuditApply> = {
  outputContract: CODE_AUDIT_OUTPUT_CONTRACT,
  metadata: {
    id: '08c2-code-audit',
    workflowType: 'workflow',
    index: 8.85,
    title: 'Code audit (broad)',
    description:
      'Broad, report-only audit of the written code against the spec. Findings surface at gate 2; a reject there hands them to the implementer to validate and act on the valid ones.',
    requiresCli: false,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { broadAudit: true },
    });
    if (task?.broadAudit === false || (await implementationSupplied(ctx))) return false;
    const worktree = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    return Boolean((worktree?.output as { worktreePath?: string } | null)?.worktreePath);
  },

  async detect(ctx: StepContext): Promise<CodeAuditDetect> {
    const worktree = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const wt = worktree?.output as { worktreePath?: string } | null;
    if (!wt?.worktreePath) {
      throw new Error('08c2-code-audit requires 01-worktree-setup to have produced a worktree');
    }
    // Section index + a pointer to the on-disk `.haive/spec.md` gate 1 wrote, not the whole
    // document: this agent is a fresh CLI process that only needs to know what the change
    // must deliver, and can Read any section it needs in full.
    const spec = (await resolveSpecView(ctx)).text;
    return {
      spec,
      implementationFiles: await collectImplementationFiles(ctx, wt.worktreePath),
    };
  },

  llm: {
    prepare: async ({ ctx, detected }) => hydrateNoSpecBrief(ctx, detected as CodeAuditDetect),
    requiredCapabilities: ['tool_use'],
    // Report-only audit: reads code, writes findings. See 04a-spec-audit.
    toolProfile: 'rag_only',
    timeoutMs: AUDIT_TIMEOUT_MS,
    buildPrompt: (args) => {
      const d = args.detected as CodeAuditDetect;
      // In buildPrompt, not detect(), so a replayed detect_output is guarded too — and
      // still before the CLI is dispatched. See assertReviewableChange.
      assertReviewableChange('08c2-code-audit', d.implementationFiles);
      return [
        ...AUDIT_RULES,
        '',
        ...REPO_IS_DATA_LINES,
        '',
        changedFilesBlock(
          d.implementationFiles,
          'Changed files to review (read each in full)',
          NO_CHANGE_SET_FALLBACK,
        ),
        '',
        '=== Spec (what the change must deliver) ===',
        d.spec || '(no spec recorded)',
        '',
        // Same position as 08c's: after the persona and after REPO_IS_DATA_LINES, whose
        // carve-out this block states. This pass builds its own prompt rather than going
        // through reviewAssignment, so it has to be added by hand or a defect only the
        // broad auditor finds reaches gate 2 with no project-rule citation.
        INVARIANT_CITATION,
        '',
        INSIGHTS_INSTRUCTION,
        '',
        preReportGate({
          severity:
            'Defend the chosen severity: reserve critical/high for a defect that would break behaviour, lose data or expose a vulnerability; a real finding that leaves the code working is medium or low.',
          outOfScope:
            'Report a valid out-of-scope observation under `## INSIGHTS`, never in `findings`.',
        }),
      ].join('\n');
    },
    // Smoke tests (HAIVE_TEST_BYPASS_LLM=1) get an empty audit.
    bypassStub: () => ({ findings: [] }),
  },

  async apply(ctx, args): Promise<CodeAuditApply> {
    const report = parseCodeAuditResult(args.llmOutput);
    const findings = report?.findings ?? [];
    // Report-only step: nothing here blocks, so every finding records blocking:false.
    await recordReviewFindings(
      ctx,
      '08c2-code-audit',
      findings
        .filter((f) => (f.issue ?? '').trim().length > 0)
        .map((f) => ({
          reviewerId: 'code-auditor',
          cliInvocationId: args.llmInvocationId ?? null,
          severity: f.severity,
          issue: f.issue as string,
          path: f.path,
          lines: f.lines,
          fix: f.fix,
          blocking: false,
          raw: f,
        })),
    );
    return {
      audited: true,
      ...(!report || report.incomplete ? { incomplete: true } : {}),
      findings,
      coverage: fileCoverage(args.detected.implementationFiles),
    };
  },
};
stampVerificationStep(codeAuditStep, 'audit');
