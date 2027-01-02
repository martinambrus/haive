import {
  CHECK_RESULT_ROLES,
  STEP_ROLE_REGISTRY,
  safeParseStepOutput,
} from '@haive/shared/step-outputs';
import { checkResultHistoryProducer } from '../../read-check-result.js';
import { readStepRole, STEP_ROLES, type RoleTaskPin } from '@haive/shared/step-outputs';
import { loadRoleTaskPin } from '../../role-task-pin.js';
import { findingFingerprint, splitLocation } from './_review-findings.js';
import { learningLabel } from './_learning-label.js';
import { asc, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  coerceReviewSeverity,
  isBlockingSeverity,
  normalizeCweId,
  severityRank,
} from '@haive/shared/review';
import type { ReviewSeverity } from '@haive/shared/review';
import { balanceFences, fenceSafe, fencedAgentBlock } from '../_untrusted-repo.js';
import { HUMAN_REJECT_SOURCES, cutHead } from './_fix-loop.js';

/* ------------------------------------------------------------------ */
/* Task-history digest — mines the PERSISTED run history (fix-loop     */
/* diagnoses, validation/review/QA findings, the user's gate reactions,*/
/* runtime/browser errors) into a curated, BOUNDED, complexity-tiered  */
/* digest for the learning agent. NEVER feeds raw cli_invocation       */
/* transcripts — only structured outputs + capped diagnoses. Depth     */
/* scales with how much actually went wrong.                            */
/* ------------------------------------------------------------------ */

export type DigestTier = 'low' | 'medium' | 'high';

const HUMAN_REACTIONS_HEADER = '## Human reviewer reactions';
const USER_STEERING_HEADER = '## User steering (mid-run course-corrections)';

export interface TaskHistoryDigest {
  /** Rendered markdown digest to inject into the learning prompt. */
  text: string;
  refs?: Record<string, { findingId: string } | { gateRejectionEventId: string }>;
  tier: DigestTier;
  maxRound: number;
  fixLoopCount: number;
  findingCount: number;
  /** Mid-run steering events mined from this task (a friction signal). */
  steerCount: number;
  /** Set by this renderer, which fences agent text where it writes it by its provenance mark; a
   *  digest persisted before it lacks the field (older code set `fenced` while leaving unmarked
   *  person-source rows bare) and is fenced whole at prompt-build time. */
  fencedByProvenance?: true;
}

const TIER_TOTAL_CAP: Record<DigestTier, number> = { low: 1500, medium: 6000, high: 20000 };
const DIAGNOSIS_ITEM_CAP: Record<DigestTier, number> = { low: 700, medium: 1000, high: 2500 };
const DIAGNOSIS_COUNT: Record<DigestTier, number> = { low: 1, medium: 3, high: 12 };
const SOFT_FINDING_CAP: Record<DigestTier, number> = { low: 4, medium: 12, high: 40 };

interface Finding {
  fingerprints: string[];
  findingId?: string;
  severity: ReviewSeverity;
  where: string;
  desc: string;
  fix: string;
  source: string;
}

function clip(s: string, max: number): string {
  const t = (s ?? '').trim();
  return t.length > max ? `${t.slice(0, max)}… [truncated]` : t;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Normalize one finding-step's structured output into severity-bearing findings. */
function extractFindings(stepId: string, output: unknown): Finding[] {
  if (!output || typeof output !== 'object') return [];
  const o = output as Record<string, unknown>;
  const out: Finding[] = [];

  if (stepId === '07b-phase-4-validate') {
    for (const it of asArray(o.issues)) {
      const i = it as Record<string, unknown>;
      out.push({
        severity: coerceReviewSeverity(i.severity, 'low'),
        where: str(i.file),
        desc: str(i.description),
        fix: str(i.fix),
        source: '07b-validate',
        fingerprints: [
          findingFingerprint('validator', splitLocation(str(i.file)).path, str(i.description)),
        ],
      });
    }
  } else if (stepId === STEP_ROLES.codeReview) {
    // `refuted` findings are skipped throughout: a refuter disproved them against the
    // code, so they are not evidence of anything the next task should learn from.
    for (const it of asArray((o.peer as Record<string, unknown> | undefined)?.findings)) {
      const i = it as Record<string, unknown>;
      if (i.refuted === true) continue;
      out.push({
        severity: coerceReviewSeverity(i.severity, 'low'),
        where: str(i.path),
        desc: str(i.issue),
        fix: str(i.fix),
        source: '08c-peer',
        fingerprints: [findingFingerprint('peer-reviewer', str(i.path), str(i.issue))],
      });
    }
    for (const it of asArray((o.security as Record<string, unknown> | undefined)?.findings)) {
      const i = it as Record<string, unknown>;
      if (i.refuted === true) continue;
      // Normalized here too, not only at parse: this also reads rows written before
      // 08c normalized the field, where `n/a` and prose were stored verbatim.
      const cwe = normalizeCweId(i.cwe) ?? '';
      out.push({
        severity: coerceReviewSeverity(i.severity, 'low'),
        where: str(i.path),
        desc: `${cwe ? `[${cwe}] ` : ''}${str(i.issue)}`,
        fix: str(i.fix),
        source: '08c-security',
        fingerprints: [findingFingerprint('security-code-reviewer', str(i.path), str(i.issue))],
      });
    }
    for (const lens of asArray(o.extraLenses)) {
      const l = lens as Record<string, unknown>;
      for (const it of asArray(l.findings)) {
        const i = it as Record<string, unknown>;
        if (i.refuted === true) continue;
        out.push({
          severity: coerceReviewSeverity(i.severity, 'low'),
          where: str(i.path),
          desc: str(i.issue),
          fix: str(i.fix),
          source: `08c-${str(l.id) || 'lens'}`,
          fingerprints: [findingFingerprint(str(l.id), str(i.path), str(i.issue))],
        });
      }
    }
  } else if (stepId === '08d-adversarial-qa') {
    for (const it of asArray(o.findings)) {
      const i = it as Record<string, unknown>;
      out.push({
        severity: coerceReviewSeverity(i.severity, 'low'),
        where: str(i.location),
        desc: str(i.impact) || str(i.category),
        fix: str(i.fix),
        source: '08d-qa',
        fingerprints: asArray(i.fingerprints).map(str),
      });
    }
  }
  return out.filter((f) => f.desc);
}

/** Runtime / browser errors (not severity-bearing) from 08 + 08a outputs. */
function extractRuntimeErrors(stepId: string, output: unknown): string[] {
  if (!output || typeof output !== 'object') return [];
  const o = output as Record<string, unknown>;
  const out: string[] = [];
  if (stepId === '08-phase-5-verify') {
    const rs = o.runtimeSmoke as Record<string, unknown> | null;
    if (rs && rs.ran === true && rs.passed === false) {
      out.push(`runtime smoke (HTTP ${rs.httpStatus ?? '?'}): ${clip(str(rs.errorExcerpt), 600)}`);
    }
  } else if (stepId === '08a-browser-verify') {
    for (const e of asArray(o.consoleErrors).slice(0, 5)) out.push(`console: ${clip(str(e), 300)}`);
    for (const e of asArray(o.networkErrors).slice(0, 5)) out.push(`network: ${clip(str(e), 300)}`);
    for (const f of asArray(o.failures).slice(0, 5)) {
      const ff = f as Record<string, unknown>;
      out.push(`browser-test: ${clip(str(ff.description), 300)}`);
    }
  }
  return out;
}

/** Build the curated, bounded, complexity-tiered digest of what happened during
 *  the task: per-round diagnoses, findings (by severity), human gate reactions,
 *  and runtime/browser errors. */
export interface DigestStepInput {
  id?: string;
  status?: string;
  stepId: string;
  round: number;
  output: unknown;
}

export interface DigestEventInput {
  id?: string;
  eventType: string;
  payload: Record<string, unknown> | null;
}

/** Fetch the task's steps + events, then render the digest. */
export async function buildTaskHistoryDigest(
  db: Database,
  taskId: string,
): Promise<TaskHistoryDigest> {
  const steps = await db
    .select()
    .from(schema.taskSteps)
    .where(eq(schema.taskSteps.taskId, taskId))
    .orderBy(
      sql`${schema.taskSteps.runSeq} ASC NULLS LAST`,
      asc(schema.taskSteps.stepIndex),
      asc(schema.taskSteps.round),
    );
  const events = await db
    .select()
    .from(schema.taskEvents)
    .where(eq(schema.taskEvents.taskId, taskId))
    .orderBy(asc(schema.taskEvents.createdAt));
  const findings = steps.length
    ? await db.query.reviewFindings.findMany({
        where: eq(schema.reviewFindings.taskId, taskId),
        columns: {
          id: true,
          taskId: true,
          taskStepId: true,
          round: true,
          fingerprint: true,
          disposition: true,
        },
      })
    : [];
  return renderTaskHistoryDigest(steps, events, await loadRoleTaskPin(db, taskId), {
    taskId,
    findings,
  });
}

/** Pure renderer (exported for unit tests) over already-fetched step + event rows. */
export function renderTaskHistoryDigest(
  steps: DigestStepInput[],
  events: DigestEventInput[],
  task: RoleTaskPin,
  scope?: {
    taskId: string;
    findings: Pick<
      typeof schema.reviewFindings.$inferSelect,
      'id' | 'taskId' | 'taskStepId' | 'round' | 'fingerprint' | 'disposition'
    >[];
  },
): TaskHistoryDigest {
  const physical = new Map<string, string>();
  for (const row of scope?.findings ?? []) {
    if (row.taskId === scope?.taskId && row.taskStepId && row.disposition !== 'dismissed_refuted')
      physical.set(`${row.taskStepId}:${row.round}:${row.fingerprint}`, row.id);
  }
  const refs: NonNullable<TaskHistoryDigest['refs']> = {};
  function label(kind: 'F' | 'G', id?: string) {
    if (!scope || !id) return '';
    const key = learningLabel(kind, scope.taskId, id);
    refs[key] = kind === 'F' ? { findingId: id } : { gateRejectionEventId: id };
    return ` [${key}]`;
  }
  const reviewId = readStepRole(task, STEP_ROLES.codeReview, (b) => b.stepId);
  const validationId = checkResultHistoryProducer(task, CHECK_RESULT_ROLES.validation);
  const verifyId = checkResultHistoryProducer(task, CHECK_RESULT_ROLES.verify);
  const browserId = checkResultHistoryProducer(task, CHECK_RESULT_ROLES.browser);
  const qaId = checkResultHistoryProducer(task, CHECK_RESULT_ROLES.adversarialQa);
  const checkOutput = (
    s: DigestStepInput,
    role: (typeof CHECK_RESULT_ROLES)[keyof typeof CHECK_RESULT_ROLES],
  ) => {
    if (s.stepId === STEP_ROLE_REGISTRY[role].legacyStepId) return s.output;
    if (s.status !== undefined && s.status !== 'done') return null;
    const parsed = safeParseStepOutput(STEP_ROLE_REGISTRY[role].contract, s.output);
    return parsed.success ? parsed.data : null;
  };
  const maxRound = steps.reduce((m, s) => Math.max(m, s.round ?? 0), 0);
  const fixLoopEvents = events.filter((e) => e.eventType === 'fix_loop.requested');
  const fixLoopCount = fixLoopEvents.length;
  const escalated = events.some(
    (e) => e.eventType === 'fix_loop.oscillation_detected' || e.eventType === 'fix_loop.escalated',
  );

  const findings: Finding[] = [];
  const runtimeErrors: string[] = [];
  for (const s of steps) {
    const start = findings.length;
    if (s.stepId === reviewId) findings.push(...extractFindings(STEP_ROLES.codeReview, s.output));
    if (s.stepId === validationId)
      findings.push(
        ...extractFindings(
          STEP_ROLE_REGISTRY[CHECK_RESULT_ROLES.validation].legacyStepId,
          checkOutput(s, CHECK_RESULT_ROLES.validation),
        ),
      );
    // Preserve the legacy canonical QA/review dedupe, but a distinct bound QA
    // port on the same producer carries its own findings, just like validation.
    if (
      s.stepId === qaId &&
      (s.stepId !== reviewId ||
        qaId !== STEP_ROLE_REGISTRY[CHECK_RESULT_ROLES.adversarialQa].legacyStepId)
    )
      findings.push(
        ...extractFindings(
          STEP_ROLE_REGISTRY[CHECK_RESULT_ROLES.adversarialQa].legacyStepId,
          checkOutput(s, CHECK_RESULT_ROLES.adversarialQa),
        ),
      );
    // Resolve only within the producer row that supplied this projection. A merged QA
    // survivor with several physical matches cannot identify a single motivating report.
    for (const f of findings.slice(start)) {
      if (!s.id) continue;
      const matches = new Set(
        f.fingerprints.map((fp) => physical.get(`${s.id}:${s.round}:${fp}`)).filter(Boolean),
      );
      if (matches.size === 1) f.findingId = matches.values().next().value;
    }
    if (s.stepId === verifyId)
      runtimeErrors.push(
        ...extractRuntimeErrors(
          STEP_ROLE_REGISTRY[CHECK_RESULT_ROLES.verify].legacyStepId,
          checkOutput(s, CHECK_RESULT_ROLES.verify),
        ),
      );
    if (s.stepId === browserId)
      runtimeErrors.push(
        ...extractRuntimeErrors(
          STEP_ROLE_REGISTRY[CHECK_RESULT_ROLES.browser].legacyStepId,
          checkOutput(s, CHECK_RESULT_ROLES.browser),
        ),
      );
  }
  const findingCount = findings.length;

  // Mid-run steering events = a high-value friction signal (the user only nudges
  // when the agent drifted). Mine them like gate reactions and let them raise the
  // tier so a heavily-steered task is learned from in more depth.
  const steerEvents = events.filter((e) => e.eventType === 'steering.nudge');
  const steerCount = steerEvents.length;
  const steers = steerEvents
    .map((e) => {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      return { round: typeof p.round === 'number' ? p.round : 0, text: str(p.text) };
    })
    .filter((s) => s.text.trim());

  const tier: DigestTier =
    maxRound >= 3 || fixLoopCount >= 3 || findingCount >= 15 || escalated || steerCount >= 3
      ? 'high'
      : maxRound === 0 && findingCount <= 3 && steerCount === 0
        ? 'low'
        : 'medium';

  // Gate reactions — ALL reject feedback, verbatim (short, high-value: the human
  // reactions the old note-taking workflow lost). Gate-2 feedback rides the
  // fix-loop diagnosis, so it surfaces in the diagnoses section instead.
  const reactions: { text: string; id?: string }[] = [];
  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.eventType === 'business_requirements.rejected' && str(p.feedback).trim()) {
      reactions.push({
        id: e.id,
        text: `Requirements rejected: "${fenceSafe(clip(str(p.feedback), 500))}"`,
      });
    } else if (e.eventType === 'spec.rejected' && str(p.feedback).trim()) {
      reactions.push({
        id: e.id,
        text: `Spec rejected: "${fenceSafe(clip(str(p.feedback), 500))}"`,
      });
    }
  }

  // Per-round diagnoses, chronological (the INITIAL problem is most informative
  // when the tier caps the count); high tier keeps the full progression.
  const diagnoses = fixLoopEvents
    .map((e) => {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      return {
        round: typeof p.round === 'number' ? p.round : 0,
        source: str(p.sourceStepId),
        rejectionId: p.sourceStepId === '09-gate-2-verify-approval' ? e.id : undefined,
        diagnosis: str(p.diagnosis),
        machineFenced: p.machineFenced === true,
      };
    })
    .filter((d) => d.diagnosis.trim())
    .slice(0, DIAGNOSIS_COUNT[tier]);

  const lines: string[] = [
    `(complexity: ${tier} — ${maxRound} fix-loop round(s), ${fixLoopCount} loop-back(s), ${findingCount} finding(s)${steerCount > 0 ? `, ${steerCount} user steer(s)` : ''}${escalated ? ', escalated to a human gate' : ''})`,
  ];

  if (diagnoses.length > 0) {
    lines.push('', '## What blocked it (round by round)');
    for (const d of diagnoses) {
      const head = `- round ${d.round} via ${d.source || 'review'}${label('G', d.rejectionId)}:`;
      const cut = cutHead(d.diagnosis.trim(), DIAGNOSIS_ITEM_CAP[tier], '… [truncated]');
      if (HUMAN_REJECT_SOURCES.has(d.source) && d.machineFenced) {
        lines.push(`${head} ${balanceFences(cut)}`);
      } else lines.push(head, fencedAgentBlock(cut));
    }
  }

  if (reactions.length > 0) {
    lines.push('', HUMAN_REACTIONS_HEADER);
    for (const r of reactions) lines.push(`- ${r.text}${label('G', r.id)}`);
  }

  // Mid-run steering — the user course-corrected a running agent. Verbatim and
  // never truncated away (human signal), like gate reactions.
  if (steers.length > 0) {
    lines.push('', USER_STEERING_HEADER);
    for (const s of steers) lines.push(`- round ${s.round}: "${fenceSafe(clip(s.text, 500))}"`);
  }

  if (findings.length > 0) {
    const sorted = [...findings].sort(
      (a, b) => severityRank(a.severity) - severityRank(b.severity),
    );
    const critHigh = sorted.filter((f) => isBlockingSeverity(f.severity));
    const lower = sorted.filter((f) => !isBlockingSeverity(f.severity));
    const lowerShown = lower.slice(0, SOFT_FINDING_CAP[tier]);
    lines.push('', '## Findings (validation / review / QA)');
    lines.push(
      fencedAgentBlock(
        [...critHigh, ...lowerShown]
          .map((f) => {
            const fixPart = f.fix ? ` -> ${clip(f.fix, 200)}` : '';
            return `- [${f.severity}] ${f.where ? `${f.where}: ` : ''}${clip(f.desc, 300)}${fixPart} (${f.source})${label('F', f.findingId)}`;
          })
          .join('\n'),
      ),
    );
    const dropped = lower.length - lowerShown.length;
    if (dropped > 0) lines.push(`- (+${dropped} more lower-severity findings)`);
  }

  if (runtimeErrors.length > 0) {
    lines.push('', '## Runtime / browser errors');
    lines.push(fencedAgentBlock(runtimeErrors.map((e) => `- ${e}`).join('\n')));
  }

  const full = lines.join('\n').trim();
  let text = full;
  // Charge the tier for history only: each marker that starts inside the kept head widens it by
  // its own length, so it is kept whole. A marker past the cut buys the history nothing.
  let cap = TIER_TOTAL_CAP[tier];
  if (text.length > cap) {
    const markers = Object.keys(refs)
      .flatMap((key) => {
        const token = ` [${key}]`;
        const at: [number, number][] = [];
        for (let i = full.indexOf(token); i >= 0; i = full.indexOf(token, i + token.length)) {
          at.push([i, token.length]);
        }
        return at;
      })
      .sort((a, b) => a[0] - b[0]);
    for (const [at, length] of markers) {
      if (at > cap) break;
      cap += length;
    }
  }
  if (text.length > cap) {
    text = cutHead(text, cap, `… [digest truncated at ${tier}-tier cap]`);
  }

  // The tier cap can cut a line. Only complete host markers survive. A lookalike
  // earlier in a quoted diagnosis must never rescue a marker beyond the cut.
  const shown = Object.fromEntries(
    Object.entries(refs).filter(([key]) => {
      const token = `[${key}]`;
      return text.includes(token) && text.startsWith(token, full.lastIndexOf(token));
    }),
  );
  return {
    text,
    ...(Object.keys(shown).length ? { refs: shown } : {}),
    tier,
    maxRound,
    fixLoopCount,
    findingCount,
    steerCount,
    fencedByProvenance: true,
  };
}
