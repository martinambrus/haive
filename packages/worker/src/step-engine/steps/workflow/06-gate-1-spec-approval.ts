import { legacyRoleOutput } from '../../read-role.js';
import { readSpecStages } from './_spec-artifact.js';
import type { FormSchema, InfoSection, PlanEdgeKind } from '@haive/shared';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { latestReview } from './05-phase-0b5-spec-quality.js';
import { recordSpecDecision } from './_spec-feedback.js';
import { resolveTaskWorktreePath, writeSpecArtifact } from './_spec-artifact.js';
import { codeBlock } from './_plan-ops.js';
import { coerceReviewSeverity, isBlockingSeverity } from '@haive/shared/review';
import { fencedLines, scanFences } from '@haive/shared/markdown-fences';
import {
  resolveAffectedComponentsForIds,
  type AffectedComponents,
} from './_affected-components.js';

interface SpecGateDetect {
  scopeQuestions?: string[];
  /** Full spec body (markdown). The renderer turns this into HTML inside
   *  the expandable "Full specification" section. */
  specBody: string;
  /** Short executive view derived from the spec — the first ~6 lines of
   *  meaningful prose. Falls back to a leading slice when no headings/
   *  paragraphs are present. */
  specSummary: string;
  reviewIncomplete?: true;
  correctionIncomplete?: true;
  qualityScore: number | null;
  qualityVerdict: string | null;
  qualityFindings: string[];
  iterationHistory: string[];
  exhaustedBudget: boolean;
  /** The plan components the spec named and what they reach, resolved by 04 from
   *  node IDS rather than from the agent's prose. Null when the repo has no plan
   *  or the spec named nothing — the section is then simply absent. */
  affectedComponents: AffectedComponents | null;
  /** Whose plan those ids belong to; the renderer links each row to it. Null on
   *  a task with no repository, which also means there is no plan to show. */
  repositoryId: string | null;
}

interface SpecGateApply {
  decision: 'approve' | 'reject';
  feedback: string;
}

/**
 * The affected-component set, as a structured section the web renderer draws the
 * way the plan canvas's own Impact tab does.
 *
 * It used to be one markdown list. MEASURED on a real task: 363 bullets — 161
 * named plus 202 reached — flat and unsorted in a scroller holding 10,459px,
 * with the distance that is the whole POINT of an impact answer reduced to a
 * `(2 hops)` suffix. Depth and relation become structure here instead.
 *
 * Every cap still travels with the data (`truncated`, `mermaidOmitted`,
 * `diagramSkipped`) and the renderer states each one. An approver reading a
 * short list as "nothing else is affected" is exactly the failure this view
 * exists to prevent, and it is worse here than anywhere else — this is the
 * moment they commit to the change.
 */
function affectedComponentsSection(
  a: AffectedComponents | null,
  repositoryId: string | null,
): InfoSection[] {
  if (!a || a.named.length === 0 || !repositoryId) return [];
  return [
    {
      title: 'Affected components',
      preview: `${a.named.length} named${a.reached.length > 0 ? ` • ${a.reached.length} reached` : ''}`,
      // The structured payload IS the content — see `planImpact` on the form
      // schema, which says why `body` is empty rather than a second rendering.
      body: '',
      // Closed by default: the approver's first read is the spec, and this
      // section is tall (depth groups, relation sub-groups, a diagram per
      // radius). `preview` carries the count, so nothing is hidden — the header
      // still states how wide the radius is before it is opened.
      defaultOpen: false,
      planImpact: {
        repositoryId,
        named: a.named.map((n) => ({
          id: n.id,
          title: n.title,
          parentTitle: n.parentTitle ?? null,
        })),
        hops: a.reached.map((r) => ({
          nodeId: r.id,
          title: r.title,
          depth: r.depth,
          viaKind: coercePlanEdgeKind(r.via),
          // Detect re-resolves a payload that predates this field, so by here it
          // is always present; the fallback keeps a hop out of the "reached
          // against the arrow" half rather than inventing a direction.
          reversed: r.reversed === true,
        })),
        truncated: a.truncated,
        diagrams: a.diagrams ?? [],
        namedOmitted: a.namedOmitted ?? 0,
      },
    },
  ];
}

/** The stored `via` is a plain string on a persisted payload. An unrecognised
 *  one lands on `affects` — the least specific of the three — rather than
 *  dropping the hop, which would understate the radius. */
function coercePlanEdgeKind(via: string): PlanEdgeKind {
  return via === 'depends_on' || via === 'implements' || via === 'affects' ? via : 'affects';
}

interface QualityFinding {
  dimension?: string;
  severity?: string;
  comment?: string;
}

interface SpecQualityOutput {
  source?: string;
  verdict?: string;
  score?: number;
  findings?: QualityFinding[];
  spec?: string;
  /** Present when 05 discarded that pass's `amendedSpec` as not a complete spec.
   *  Optional because iteration records written before it existed have none. */
  amendmentDiscarded?: { amendedLength?: number; currentLength?: number; headings?: number };
}

interface IterationEntry {
  iteration?: number;
  applyOutput?: SpecQualityOutput;
  exhaustedBudget?: boolean;
}

function formatFinding(f: QualityFinding): string {
  const dim = f.dimension ?? 'general';
  // Read back from 05's persisted jsonb, which for a task started before the
  // severity ladder change still holds the old vocabulary.
  const sev = coerceReviewSeverity(f.severity, 'low');
  const comment = f.comment ?? '';
  return `[${sev.toUpperCase()}] ${dim}: ${comment}`;
}

/** One line per spec-quality pass for the gate's iteration history. Exported
 *  for its unit test, like `buildSpecSummary` and `extractMermaidBlocks`. */
export function summariseIteration(entry: IterationEntry): string {
  const idx = (entry.iteration ?? 0) + 1;
  const out = entry.applyOutput;
  const verdict = typeof out?.verdict === 'string' ? out.verdict : '?';
  const score = typeof out?.score === 'number' ? `${out.score}/10` : '?/10';
  const findings = Array.isArray(out?.findings) ? out!.findings! : [];
  const severities = findings.map((f) => coerceReviewSeverity(f.severity, 'low'));
  const blocking = severities.filter(isBlockingSeverity).length;
  const advisory = severities.length - blocking;
  const line = `Iteration ${idx}: ${verdict}, score ${score}, ${findings.length} finding(s) (${blocking} blocking / ${advisory} advisory)`;
  // A discarded amendment makes the pass a no-op on the spec, which is otherwise
  // indistinguishable from a corrector that found nothing to change. Said out
  // loud for the same reason `## Not reviewed` is: an approver must never read
  // silence as agreement.
  const discarded = out?.amendmentDiscarded;
  if (!discarded) return line;
  const size =
    typeof discarded.amendedLength === 'number' && typeof discarded.currentLength === 'number'
      ? ` (${discarded.amendedLength.toLocaleString()} chars against ${discarded.currentLength.toLocaleString()})`
      : '';
  return `${line} — amendment discarded as not a complete spec${size}; the previous body was kept`;
}

/** Pick the first chunk of meaningful prose from a markdown spec body so
 *  the summary disclosure shows what the spec is about without forcing
 *  the user to expand the full doc. Walks lines, skipping leading blanks
 *  and code fences, and stops at the next blank line after we've collected
 *  6 non-empty lines (or hit a 1500-char budget). When the body has no
 *  obvious paragraphs, falls back to a head-of-file slice. */
export function buildSpecSummary(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length === 0) return '';
  const lines = trimmed.split('\n');
  const fenced = fencedLines(lines);
  const out: string[] = [];
  let kept = 0;
  let chars = 0;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trimEnd();
    if (fenced[i]) continue;
    if (line.trim() === '') {
      if (kept >= 6) break;
      out.push('');
      continue;
    }
    out.push(line);
    kept += 1;
    chars += line.length;
    if (kept >= 12 || chars >= 1500) break;
  }
  const result = out.join('\n').trim();
  // Body had only fenced code or whitespace — fall back to a head slice.
  return result.length > 0 ? result : trimmed.slice(0, 1500);
}

/** Pull the ```mermaid fenced blocks out of a spec body, in document order.
 *  The summary disclosure re-emits them so the architecture diagram the spec
 *  draws is visible without expanding the full spec. An unterminated fence is dropped. */
export function extractMermaidBlocks(body: string): string[] {
  return scanFences(body.split('\n'))
    .filter(
      (f) =>
        f.close !== null &&
        f.lang.toLowerCase() === 'mermaid' &&
        f.content.join('\n').trim().length > 0,
    )
    .map((f) => codeBlock(f.content.join('\n'), 'mermaid'));
}

/** Compose the markdown body for the "Specification summary" disclosure.
 *  Bundles the spec preview with the quality review snapshot and any
 *  iteration / budget warnings so the user has everything they need to
 *  decide without expanding the full spec. */
function buildSummarySection(detected: SpecGateDetect): string {
  const lines: string[] = [];
  if (detected.specSummary) {
    lines.push(detected.specSummary);
    lines.push('');
  } else {
    lines.push('_No specification was produced. The pre-planning step may have been skipped._');
    lines.push('');
  }
  // The prose preview walks past fenced blocks, so the spec's diagrams are
  // re-emitted here rather than left behind the "Full specification" toggle.
  // Skipped when the preview fell back to a head slice that already holds them.
  const diagrams = extractMermaidBlocks(detected.specBody).filter(
    (block) => !detected.specSummary.includes(block),
  );
  if (diagrams.length > 0) {
    lines.push(diagrams.length === 1 ? '## Diagram' : '## Diagrams');
    lines.push('');
    for (const block of diagrams) {
      lines.push(block);
      lines.push('');
    }
  }
  lines.push('## Quality review');
  if (detected.correctionIncomplete) {
    lines.push(
      '> ⚠️ **Incomplete correction** — the corrector’s reply could not be read in full. The previous spec was kept. Scope questions may be missing. Reject to request another pass.',
      '',
    );
  }
  if (detected.reviewIncomplete) {
    lines.push(
      '> ⚠️ **Incomplete review** — the last spec quality review could not be read in full. Reject to request another review.',
    );
  } else if (detected.qualityVerdict) {
    lines.push(`**Verdict:** ${detected.qualityVerdict}`);
  }
  lines.push(
    detected.qualityScore !== null
      ? `**Score:** ${detected.qualityScore}/10 _(final pass)_`
      : '_No quality score available._',
  );
  if (detected.qualityFindings.length > 0) {
    lines.push('');
    for (const f of detected.qualityFindings) lines.push(`- ${f}`);
  } else {
    lines.push('');
    lines.push('_No findings recorded._');
  }
  if (detected.iterationHistory.length > 0) {
    lines.push('');
    lines.push('## Iteration history');
    for (const h of detected.iterationHistory) lines.push(`- ${h}`);
  }
  if (detected.qualityVerdict === 'BLOCKING_AMBIGUITY') {
    lines.push('');
    lines.push(
      "> ⚠️ **Blocking ambiguity** — the spec quality reviewer could not resolve the spec's " +
        'intent (see findings above). Clarify the flagged questions and reject to re-run, ' +
        'rather than approving an ambiguous spec.',
    );
  }
  if (detected.exhaustedBudget && !detected.reviewIncomplete) {
    lines.push('');
    lines.push(
      '> ⚠️ **Loop budget exhausted** — the spec quality reviewer still flagged ' +
        'warn/error issues on the final pass. You can approve as-is, or reject ' +
        'and re-run with a higher iteration budget.',
    );
  }
  return lines.join('\n');
}

/**
 * Repair a payload written before the walk recorded edge DIRECTION.
 *
 * `04`'s output is persisted, so a gate reached after this shape changed still
 * replays the old one — and the grouped view keys its "Depends on" / "Depended
 * on by" headings on `reversed`, which the old shape does not carry. The node
 * ids are the durable part, so the walk is simply redone from them: no CLI, no
 * re-drafting of the spec, and one resolver so this can never disagree with what
 * `_plan-impact.ts` hands the implementer.
 *
 * `diagrams` is the marker rather than `reversed`, because it is written on
 * every new payload while an empty `reached` would carry no hop to inspect. It
 * also covers the intermediate shape that carried directions but only one
 * picture, which the reach buttons need one per radius of.
 *
 * A re-resolution that comes back empty leaves the section OFF rather than
 * rendering fabricated directions — the same thing the section already does when
 * the spec named nothing the plan still holds.
 */
async function withRelationDirections(
  ctx: StepContext,
  repositoryId: string | null,
  affected: AffectedComponents | null,
): Promise<AffectedComponents | null> {
  if (!affected || !repositoryId) return affected;
  if (Array.isArray(affected.diagrams)) return affected;
  const ids = affected.named.map((n) => n.id);
  const rewalked = await resolveAffectedComponentsForIds(ctx, repositoryId, ids);
  if (!rewalked) {
    ctx.logger.warn(
      { nodes: ids.length },
      'affected components could not be re-resolved; omitting the gate section',
    );
    return null;
  }
  return rewalked;
}

export const gate1SpecApprovalStep: StepDefinition<SpecGateDetect, SpecGateApply> = {
  metadata: {
    id: '06-gate-1-spec-approval',
    workflowType: 'workflow',
    index: 6,
    title: 'Gate 1: Spec approval',
    description:
      'Presents the drafted specification and its quality review so the user can approve the spec before implementation starts.',
    requiresCli: false,
  },

  async detect(ctx: StepContext): Promise<SpecGateDetect> {
    const stages = await readSpecStages(ctx);
    const planOutput = legacyRoleOutput(stages.draft);
    const qualityOutput = legacyRoleOutput(stages.checked);
    const resolvedOutput = legacyRoleOutput(stages.resolved);
    // Prefer the post-checkpoint spec (05a: user/agent warning fixes), then the
    // 05 amended body, then the original 04 spec/summary.
    const specBody =
      resolvedOutput.spec ?? qualityOutput.spec ?? planOutput.spec ?? planOutput.summary ?? '';
    const iterations = (
      stages.checked.producer === null ? [] : stages.checked.iterations
    ) as IterationEntry[];
    // A final correction carries the preceding assessment forward, even when it was a stub.
    const review = latestReview(iterations);
    const reviewIncomplete = review?.source === 'stub' || review?.incomplete === true;
    const correctionIncomplete =
      resolvedOutput.incomplete === true ||
      (qualityOutput.incomplete === true && iterations.at(-1)?.applyOutput?.source !== 'review');
    const exhaustedBudget = iterations.some((entry) => entry.exhaustedBudget === true);
    const [task] = await ctx.db
      .select({ repositoryId: schema.tasks.repositoryId })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, ctx.taskId))
      .limit(1);
    const repositoryId = task?.repositoryId ?? null;

    return {
      scopeQuestions: [
        ...new Set([
          ...((qualityOutput as { scopeQuestions?: string[] }).scopeQuestions ?? []),
          ...(resolvedOutput.scopeQuestions ?? []),
        ]),
      ],
      specBody,
      specSummary: buildSpecSummary(specBody),
      ...(reviewIncomplete ? { reviewIncomplete: true } : {}),
      ...(correctionIncomplete ? { correctionIncomplete: true } : {}),
      qualityScore:
        !reviewIncomplete && typeof qualityOutput.score === 'number' ? qualityOutput.score : null,
      qualityVerdict: typeof qualityOutput.verdict === 'string' ? qualityOutput.verdict : null,
      qualityFindings: Array.isArray(qualityOutput.findings)
        ? qualityOutput.findings.map((f) =>
            typeof f === 'object' && f !== null ? formatFinding(f) : String(f),
          )
        : [],
      iterationHistory: iterations.map(summariseIteration),
      exhaustedBudget,
      affectedComponents: await withRelationDirections(
        ctx,
        repositoryId,
        planOutput.affectedComponents ?? null,
      ),
      repositoryId,
    };
  },

  form(_ctx, detected): FormSchema {
    const summaryBody = buildSummarySection(detected);
    const fullSpecBody =
      detected.specBody.trim().length > 0
        ? detected.specBody
        : '_No specification was produced. The pre-planning step may have been skipped._';
    const summaryPreview =
      detected.qualityScore !== null
        ? `quality ${detected.qualityScore}/10` +
          (detected.exhaustedBudget ? ' • budget exhausted' : '')
        : detected.qualityFindings.length > 0
          ? `${detected.qualityFindings.length} finding(s)`
          : undefined;
    const fullPreview =
      detected.specBody.trim().length > 0
        ? `${detected.specBody.length.toLocaleString()} chars`
        : 'empty';
    const scopeQuestions = detected.scopeQuestions ?? [];
    const needsClarification =
      scopeQuestions.length > 0 || detected.qualityVerdict === 'BLOCKING_AMBIGUITY';
    const infoSections: InfoSection[] = [
      ...(scopeQuestions.length
        ? [
            {
              title: 'Scope decisions required',
              body: scopeQuestions.map((question, index) => `${index + 1}. ${question}`).join('\n'),
              defaultOpen: true,
            },
          ]
        : []),
      {
        title: 'Specification summary',
        ...(summaryPreview ? { preview: summaryPreview } : {}),
        body: summaryBody,
        defaultOpen: true,
      },
      {
        title: 'Full specification',
        preview: fullPreview,
        body: fullSpecBody,
      },
      ...affectedComponentsSection(detected.affectedComponents, detected.repositoryId),
    ];
    return {
      title: 'Gate 1: Spec approval',
      description: needsClarification
        ? 'Clarify the questions below and reject to regenerate and review the specification. The revised spec must include your answer before it can be approved.'
        : 'Review the spec drafted in phase 0b and approve it before implementation begins. Reject with feedback to send it back for an automatic re-draft (the spec is regenerated and re-reviewed here).',
      infoSections,
      fields: [
        {
          type: 'radio',
          id: 'decision',
          label: needsClarification ? 'Revise the specification' : 'Approve the specification?',
          options: needsClarification
            ? [{ value: 'reject', label: 'Reject — clarify and re-draft' }]
            : [
                { value: 'approve', label: 'Approve — proceed to implementation' },
                { value: 'reject', label: 'Reject — request changes and re-draft' },
              ],
          default:
            needsClarification || detected.reviewIncomplete || detected.correctionIncomplete
              ? 'reject'
              : 'approve',
          required: true,
        },
        {
          type: 'textarea',
          id: 'feedback',
          label: scopeQuestions.length
            ? 'Answer the scope questions or give revision instructions'
            : needsClarification
              ? 'Clarify the blocking ambiguity or give revision instructions'
              : 'Feedback for the implementation phase',
          required: needsClarification,
          rows: 4,
        },
      ],
      submitLabel: 'Record decision',
    };
  },

  // Reject does NOT halt the workflow: it re-enters the spec generator (04) so the spec
  // is re-drafted with the recorded feedback, re-runs the quality review, and comes back
  // here for another approval. Approve returns null here and the step finalizes, recording
  // the run configuration and proceeding to implementation.
  reviseLoop: {
    evaluate: (out) =>
      out.decision === 'reject' ? { targetStepId: '04-phase-0b-pre-planning' } : null,
  },

  async apply(ctx, args): Promise<SpecGateApply> {
    const values = args.formValues as Record<string, unknown> & {
      decision?: string;
      feedback?: string;
    };
    const decision: 'approve' | 'reject' = values.decision === 'reject' ? 'reject' : 'approve';
    const feedback = typeof values.feedback === 'string' ? values.feedback : '';
    const needsClarification =
      (args.detected.scopeQuestions?.length ?? 0) > 0 ||
      args.detected.qualityVerdict === 'BLOCKING_AMBIGUITY';
    if (needsClarification && !feedback.trim()) {
      throw new Error(
        'Clarify the blocking ambiguity or scope questions before recording the spec decision.',
      );
    }
    if (needsClarification && decision !== 'reject') {
      throw new Error(
        'Reject with clarification to regenerate and review the spec before approval.',
      );
    }
    ctx.logger.info({ decision }, 'spec gate decision recorded');
    if (decision === 'reject') {
      // Record the rejection feedback, then return normally (no throw, no halt). The
      // reviseLoop hook below re-enters the spec generator (04): the revise route resets
      // the 04..06 rows but task_events survive, so 04 reads this feedback to pre-fill AND
      // auto-submit its re-draft — no manual Re-run.
      await recordSpecDecision(ctx, 'reject', feedback);
      ctx.logger.info('spec rejected; re-drafting with feedback');
      return { decision, feedback };
    }

    // Approve: the run configuration is collected by the next step (06-run-config).
    // Clears any outstanding spec rejection so a later, unrelated re-draft starts clean.
    await recordSpecDecision(ctx, 'approve', feedback);
    // Materialize the approved spec inside the worktree so every later agent can Read it
    // instead of carrying the whole document in its prompt. Best-effort: a missing artifact
    // only means the spec consumers fall back to embedding the full text, so it must never
    // fail the gate.
    const spec = args.detected.specBody;
    if (spec.trim().length > 0) {
      try {
        const worktreePath = await resolveTaskWorktreePath(ctx);
        if (worktreePath) {
          await writeSpecArtifact(worktreePath, spec);
          ctx.logger.info({ worktreePath }, 'approved spec written to the worktree');
        }
      } catch (err) {
        ctx.logger.warn({ err }, 'failed to write the approved spec artifact (non-fatal)');
      }
    }
    return { decision, feedback };
  },
};
