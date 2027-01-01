import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { hasAnyKey, parseAgentJson } from './_agent-json.js';
import { retrievalGuidanceLines } from '../_retrieval-guidance.js';
import { preReportGate } from '../_pre-report-gate.js';
import { REPO_IS_DATA_ONE_CLASS_LINES } from '../_untrusted-repo.js';
import { INSIGHTS_INSTRUCTION } from './08e-insights-triage.js';
import { coerceReviewSeverity } from '@haive/shared/review';
import type { ReviewSeverity } from '@haive/shared/review';

// 04a — broad spec audit (report-only). A single one-shot reviewer reads the
// drafted spec as broadly as possible — not just the fixed dimensions the gating
// 05-phase-0b5 reviewer scores — and reports every discrepancy, error, ambiguity
// or omission that would stop an LLM implementing the feature from this spec
// alone. It FIXES nothing: its findings are MERGED into 05a-resolve-spec-warnings,
// whose existing validate-then-act corrector applies only the valid ones, and the
// amended spec flows to gate-1. Out-of-scope observations go to 08e via the
// `## INSIGHTS` channel. Gated by tasks.broad_audit (default on); runs in
// full_workflow and plan_tasklist. Single llm dispatch, no loop hooks.

interface SpecAuditDetect {
  spec: string;
}

interface AuditFinding {
  dimension?: string;
  severity: ReviewSeverity;
  comment?: string;
}

interface SpecAuditApply {
  incomplete?: boolean;
  findings: AuditFinding[];
}

interface PrePlanningOutput {
  summary?: string;
  spec?: string;
}

/** The drafted spec to audit: the 04 pre-planning body (summary fallback). */
async function loadDraftSpec(ctx: StepContext): Promise<string> {
  const plan = await loadPreviousStepOutput(ctx.db, ctx.taskId, '04-phase-0b-pre-planning');
  const out = (plan?.output as PrePlanningOutput | null) ?? {};
  return out.spec ?? out.summary ?? '';
}

const AUDIT_RULES = [
  'You are a broad, independent SPEC AUDITOR. A separate narrow reviewer already scored',
  'this spec on a fixed set of dimensions; your job is the opposite — read the WHOLE spec',
  'and surface ANYTHING that would stop an LLM from implementing the feature correctly from',
  'this specification ALONE. Report discrepancies, incorrect statements, errors, mistakes,',
  'contradictions, ambiguities, omissions, untestable acceptance criteria, missing',
  'decisions, and references to code that does not exist — not only the narrow dimensions',
  'the gating reviewer checks.',
  '',
  'Verify every code / file / "follow the pattern from X" claim against the actual codebase,',
  'in this order:',
  // The ONE-CLASS variant: this findings array describes problems with the SPEC, so a
  // prompt-injection report filed there arrives as a spec defect — and 05a's corrector
  // would then EDIT the spec in response to something it read in a source file. The
  // `## INSIGHTS` channel is no better: 08e interpolates what lands there.
  // Before the search instruction: the rule about what an agent reads has to arrive
  // before it is told to go read. Joined into one element so the block's blank lines
  // survive however this array is assembled.
  REPO_IS_DATA_ONE_CLASS_LINES.join('\n'),
  '',
  ...retrievalGuidanceLines(),
  'A reference to code that does not exist is an error finding.',
  '',
  'Blast radius — for every component, contract, schema, or shared state this change touches,',
  'use `rag_search` to find its callers and dependents and flag where the spec fails to account',
  'for an adverse downstream effect (a broken caller, a changed contract, a migration or',
  "backward-compatibility gap, an affected integration point). Stay scoped to the change's",
  'connections — do NOT audit unrelated parts of the system.',
  '',
  'You are REPORT-ONLY: do NOT edit the spec — a separate corrector validates and applies',
  'your findings. Emit IN-SCOPE problems (things wrong with THIS spec / this feature) as',
  'findings. Put VALID-but-OUT-OF-SCOPE observations (improvements unrelated to this task)',
  'in the `## INSIGHTS` section instead — never in findings.',
  '',
  'Emit ONE JSON object inside a ```json fenced code block with the shape:',
  '{ "findings": [ { "dimension": "<short area or \\"ambiguity\\">", "severity": "medium"|"high", "comment": "<the problem; cite the spec section>" } ] }',
  'Use "high" for a gap or mistake that would cause a wrong, incomplete, or blocked',
  'implementation; "medium" for a genuine but non-blocking gap. Use no other severity. If the',
  'spec is clean, return an empty findings array.',
] as const;

/** The auditor's own report names a findings list; a spec snippet it quoted does not. */
const AUDIT_KEYS = ['findings'] as const;

/** Parse the auditor findings into the same shape 05 emits so 05a consumes them
 *  unchanged (dimension / severity high|medium / comment).
 *
 *  Only a readable empty array means "the spec is clean". Anchoring on the first
 *  fenced JSON would let a spec snippet the auditor quoted report a clean spec
 *  while its real findings went unseen. */
function parseSpecAuditReport(raw: unknown): SpecAuditApply {
  // Select before checking the list so a malformed final report replaces a clean draft.
  const report = parseAgentJson(raw, (candidate, repaired) =>
    hasAnyKey(candidate, AUDIT_KEYS) ? { findings: candidate.findings, repaired } : null,
  );
  if (!report || !Array.isArray(report.findings)) return { incomplete: true, findings: [] };

  // Only a finding with a problem statement gives the corrector something to validate.
  const findings: AuditFinding[] = [];
  for (const f of report.findings) {
    if (!hasAnyKey(f, ['comment']) || typeof f.comment !== 'string' || !f.comment.trim()) continue;
    findings.push({
      dimension: typeof f.dimension === 'string' ? f.dimension : undefined,
      // Report-only step: an unrecognised severity lands on medium, never on the
      // blocking tier, so a typo cannot force a spec revision.
      severity: coerceReviewSeverity(f.severity, 'medium'),
      comment: f.comment,
    });
  }
  const incomplete = report.repaired || findings.length !== report.findings.length;
  return { findings, ...(incomplete ? { incomplete: true } : {}) };
}

export function parseSpecAuditFindings(raw: unknown): AuditFinding[] {
  return parseSpecAuditReport(raw).findings;
}

export const specAuditStep: StepDefinition<SpecAuditDetect, SpecAuditApply> = {
  metadata: {
    id: '04a-spec-audit',
    workflowType: 'workflow',
    index: 4.6,
    title: 'Spec audit (broad)',
    description:
      'Broad, report-only audit of the drafted spec. Findings merge into the resolve-warnings step (05a) for validate-then-act correction before gate 1.',
    requiresCli: false,
  },

  // Skip when the task opted out of broad audits, or there is no drafted spec yet
  // (e.g. quick_bugfix, though path filtering already excludes this step there).
  async shouldRun(ctx: StepContext): Promise<boolean> {
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { broadAudit: true },
    });
    if (task?.broadAudit === false) return false;
    const spec = await loadDraftSpec(ctx);
    return spec.trim().length > 0;
  },

  async detect(ctx: StepContext): Promise<SpecAuditDetect> {
    return { spec: await loadDraftSpec(ctx) };
  },

  llm: {
    requiredCapabilities: ['tool_use'],
    // Report-only audit: it reads the spec and the repo and writes findings. No
    // browser, no container, nothing a user MCP server would contribute.
    toolProfile: 'rag_only',
    timeoutMs: 30 * 60 * 1000,
    buildPrompt: (args) => {
      const detected = args.detected as SpecAuditDetect;
      return [
        ...AUDIT_RULES,
        '',
        INSIGHTS_INSTRUCTION,
        '',
        preReportGate({
          citation:
            'Cite the spec section the finding is about; for a claim about the code, also the file and line you read.',
          severity:
            'Defend the chosen severity: "high" only for a gap or mistake that would leave an implementation wrong or incomplete, or leave the implementer stuck; otherwise "medium". Use no other severity.',
          outOfScope:
            'Report a valid out-of-scope improvement under `## INSIGHTS`, never in `findings`.',
        }),
        '',
        '=== Spec to audit ===',
        detected.spec || '(empty)',
      ].join('\n');
    },
    // Smoke tests (HAIVE_TEST_BYPASS_LLM=1) get an empty audit.
    bypassStub: () => ({ findings: [] }),
  },

  async apply(_ctx, args): Promise<SpecAuditApply> {
    return parseSpecAuditReport(args.llmOutput);
  },
};
