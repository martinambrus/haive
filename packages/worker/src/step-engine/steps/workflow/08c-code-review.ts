import { preReportGate } from '../_pre-report-gate.js';
import { TAMPER_CLASSES, tamperReviewNotice } from './_check-tamper.js';
import { loadTamperHistory } from './_check-tamper-store.js';
import { stampVerificationStep } from './_verification-stamps.js';
import { neutralisePersonaMarkers } from '@haive/shared/step/prompts';
import { CODE_REVIEW_OUTPUT_CONTRACT, type CodeReviewOutput } from '@haive/shared/step-outputs';
import { loadFixTestRecords } from './_fix-test-store.js';
import { fixTestReviewNotice } from './_fix-test-edits.js';
import { loadTaskMeta } from './_task-meta.js';
import { briefFromTaskMeta, hydrateTaskBrief } from './_spec-artifact.js';
import {
  findingUpstream,
  loadDependencyPolicy,
  loadReviewDependencyPolicy,
  upstreamKind,
  type DependencyPolicy,
  type UpstreamKind,
} from './_dependency-policy.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { MiningRetryError, MiningWaveError } from '../../step-definition.js';
import type {
  StepContext,
  StepDefinition,
  AgentMiningDispatch,
  AgentMiningResult,
} from '../../step-definition.js';
import {
  didNotCompleteIssue,
  miningInvocationId,
  miningOutcome,
  shouldRerollMiningAgent,
  shouldRetryMiningTerminalFailure,
  type MiningOutcome,
} from '../../mining-failure.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { agentDefinitionGuidance, retrievalGuidanceLines } from '../_retrieval-guidance.js';
import { QA_LENS_NUMBERED } from '../_qa-lenses.js';
import { isOutOfScope, SCOPE_FENCE_INSIGHTS, SCOPE_FENCE_IN_SCOPE_FLAG } from '../_scope-fence.js';
import { INVARIANT_CITATION } from '../_invariant-citation.js';
import {
  REPO_CLAIMS_ARE_NOT_EVIDENCE_LINES,
  REPO_IS_DATA_LINES,
  fencedDebtBlock,
  safeKey,
  safeTitle,
} from '../_untrusted-repo.js';
import {
  cutFindings,
  cutList,
  hasAnyKey,
  parseReviewJson,
  selectCheckReport,
} from './_agent-json.js';
import {
  taskChangeFingerprint,
  hasTaskWorktree,
  givenRuleIds,
  namesGivenRule,
  parseRuleConflicts,
  parseRuleRef,
  raiseRuleViolations,
  type RuleConflict,
} from './_gate-house-rules.js';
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
import { PROMPT_DEFECT_INSTRUCTION } from './_prompt-defect.js';
import { isStepGuidanceEnabled } from '../../guidance-context.js';
import {
  codeReviewSeatRuns,
  refuterSeatRuns,
  CONFIG_KEYS,
  configService,
  REVIEW_LENS_SEAT_IDS,
} from '@haive/shared';
import { readTolerant } from './_read-tolerant.js';
import { resolveSpecView } from './_spec-artifact.js';
import {
  coerceReviewSeverity,
  isBlockingSeverity,
  normalizeCweId,
  severityRank,
  resolveReviewDimensions,
} from '@haive/shared/review';
import type { ReviewSeverity } from '@haive/shared/review';
import {
  dimensionScopeLines,
  resolveTaskReviewDimensions,
} from '../../review-dimension-context.js';
import {
  findingFingerprint,
  hasFileLineEvidence,
  isCredentialFinding,
  loadFindingRecurrence,
  recordReviewFindings,
  recurrenceKey,
} from './_review-findings.js';

// Phase 6 — Code review (legacy phase6-code-review.md). After test management
// and before gate 2, two reviewers run IN PARALLEL via agent mining: a
// peer-reviewer (correctness/maintainability/conventions) and a
// security-code-reviewer (injection/access-control/secrets). Both defer to the
// repo's onboarded agent definition when present, else follow the embedded
// condensed persona.
//
// There is no IN-STEP fixer (parallel mining can't cleanly pair with a role-based
// fixer). Instead, blocking peer/security findings drive the cross-step fixLoop
// below: they route back to implementation (round-bumped, capped by max_fix_rounds
// with an escalation gate at the cap) and the whole post-implementation chain
// re-runs. Non-blocking findings surface at gate 2; a developer reject at gate 2 is
// the separate, uncapped human restart path. Mandatory for workflow tasks; formless.

const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

type QaLevel = 'none' | 'poc' | 'standard' | 'enterprise';

interface CodeReviewDetect {
  worktreePath?: string;
  taskBrief?: string;
  dependencyPolicy?: DependencyPolicy;
  spec: string;
  implementationFiles: ImplementationFileSet;
  debtBlock: string;
  /** Task adversarial-QA level, reused to gate the extra review lenses. */
  level: QaLevel;
  /** Learned-guidance capture is on for this task: every reviewer in the fan-out is
   *  invited to name an INSTRUCTION defect behind the findings it raised. Resolved in
   *  detect() and carried on the payload because the prompt builders are pure. */
  promptDefectCapture: boolean;
  /** Review dimensions in scope (ids from REVIEW_DIMENSIONS), task override falling
   *  back to the repository policy. Carried as ids for the same reason 07b does:
   *  a replayed detect_output survives a catalog change. */
  reviewDimensionIds: string[];
  /** Refuters per finding, resolved in detect() so an unreadable config store fails the
   *  step before the review wave is paid for. Absent on a detect stored earlier: apply
   *  then reads the live value. */
  refuteLensCount?: number;
  /** Whether the refutation pass runs; resolved and absent exactly like `refuteLensCount`. */
  refuteEnabled?: boolean;
}

type PeerFinding = CodeReviewOutput['peer']['findings'][number];
type PeerCheck = NonNullable<CodeReviewOutput['peer']['checks']>[number];
type SecurityFinding = CodeReviewOutput['security']['findings'][number];
type ReviewLensResult = CodeReviewOutput['extraLenses'][number];
export type CodeReviewApply = CodeReviewOutput & { partialReviewers?: string[] };

const peerCheckSchema = z.object({
  dimension: z.string(),
  status: z
    .string()
    .trim()
    .toLowerCase()
    .transform((value) => value.replace(/[_ ]/g, '-'))
    .pipe(z.enum(['pass', 'finding', 'not-applicable'])),
  note: z.string().default(''),
});

// A bad or legacy checks field must never discard real findings or buy a re-roll.
// Validate rows separately: an unknown status leaves that dimension uncovered.
function parsePeerChecks(raw: unknown): PeerCheck[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row) => {
    const parsed = peerCheckSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

// Some reviewers use the QA vocabulary. Preserve their issue text before
// the finding schema strips fields that the ledger does not store.
function reviewFinding<T extends z.ZodRawShape>(shape: T) {
  return z.preprocess((value) => {
    if (!hasAnyKey(value, ['description', 'title'])) return value;
    const issue = [value.issue, value.description, value.title].find(
      (text) => typeof text === 'string' && text.trim(),
    );
    return { ...value, issue };
  }, z.object(shape));
}

// Severity is coerced, not enum-validated: a repo's checked-in reviewer persona may
// still specify a pre-ladder vocabulary, and a strict enum would fail the whole
// finding rather than the one field. Unknown values land on the fallback.
const peerSchema = z.object({
  checks: z.unknown().optional().transform(parsePeerChecks),
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'DISCUSS']).optional(),
  findings: z
    .array(
      reviewFinding({
        severity: z
          .unknown()
          .optional()
          .transform((v) => coerceReviewSeverity(v, 'low')),
        path: z.string().optional(),
        lines: z.string().optional(),
        issue: z.string().regex(/\S/),
        snippet: z.string().optional(),
        fix: z.string().optional(),
        rule: z.unknown().optional().transform(parseRuleRef),
      }),
    )
    .default([]),
  positives: z.array(z.string()).default([]),
  rule_conflicts: z.unknown().optional().transform(parseRuleConflicts),
});

const securitySchema = z.object({
  verdict: z.enum(['SECURE', 'NEEDS_FIXES', 'VULNERABLE']).optional(),
  findings: z
    .array(
      reviewFinding({
        severity: z
          .unknown()
          .optional()
          .transform((v) => coerceReviewSeverity(v, 'low')),
        in_scope: z.unknown().optional(),
        path: z.string().optional(),
        line: z.union([z.string(), z.number()]).optional(),
        // Normalized at the boundary rather than at each reader: isCredentialCwe decides
        // from this whether the finding's snippet is a secret, and it cannot decide that
        // on `cwe_089`, `n/a`, or a sentence. z.unknown for the same reason as severity
        // above — a reviewer answering with a number must not fail the whole finding.
        cwe: z
          .unknown()
          .optional()
          .transform((v) => normalizeCweId(v) ?? undefined),
        issue: z.string().regex(/\S/),
        snippet: z.string().optional(),
        attack: z.string().optional(),
        fix: z.string().optional(),
      }),
    )
    .default([]),
});

// Extra review lenses reuse the peer finding shape (verdict + findings, no
// positives), so one schema/parser covers operational and performance both.
const reviewLensSchema = z.object({
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'DISCUSS']).optional(),
  findings: z
    .array(
      reviewFinding({
        severity: z
          .unknown()
          .optional()
          .transform((v) => coerceReviewSeverity(v, 'low')),
        path: z.string().optional(),
        lines: z.string().optional(),
        issue: z.string().regex(/\S/),
        snippet: z.string().optional(),
        fix: z.string().optional(),
      }),
    )
    .default([]),
});

const cutPeerSchema = peerSchema.extend({
  verdict: peerSchema.shape.verdict.catch(undefined),
  findings: cutFindings(peerSchema.shape.findings.unwrap().element),
  positives: cutList(z.string()).default([]),
});
const cutSecuritySchema = securitySchema.extend({
  verdict: securitySchema.shape.verdict.catch(undefined),
  findings: cutFindings(securitySchema.shape.findings.unwrap().element),
});
const cutReviewLensSchema = reviewLensSchema.extend({
  verdict: reviewLensSchema.shape.verdict.catch(undefined),
  findings: cutFindings(reviewLensSchema.shape.findings.unwrap().element),
});

/** Parse the peer-reviewer JSON; null when unparseable. */
export function parsePeerReview(
  raw: unknown,
  isFinalAttempt = true,
): {
  incomplete?: true;
  verdict: string;
  findings: PeerFinding[];
  positives: string[];
  checks: PeerCheck[];
  ruleConflicts: RuleConflict[];
} | null {
  return parseReviewJson(
    raw,
    (candidate, cut, incomplete) => {
      const parsed = (cut ? cutPeerSchema : peerSchema).safeParse(candidate);
      if (!parsed.success) return null;
      return {
        ...(incomplete ? { incomplete: true as const } : {}),
        verdict:
          incomplete && parsed.data.verdict === 'APPROVE'
            ? 'DISCUSS'
            : (parsed.data.verdict ?? 'DISCUSS'),
        findings: parsed.data.findings,
        positives: parsed.data.positives,
        checks: parsed.data.checks,
        ruleConflicts: parsed.data.rule_conflicts,
      };
    },
    isFinalAttempt,
  );
}

/** Parse the security-code-reviewer JSON; null when unparseable. */
export function parseSecurityReview(
  raw: unknown,
  isFinalAttempt = true,
): { incomplete?: true; verdict: string; findings: SecurityFinding[] } | null {
  return parseReviewJson(
    raw,
    (candidate, cut, incomplete) => {
      const parsed = (cut ? cutSecuritySchema : securitySchema).safeParse(candidate);
      if (!parsed.success) return null;
      return {
        ...(incomplete ? { incomplete: true as const } : {}),
        verdict:
          incomplete && parsed.data.verdict === 'SECURE'
            ? 'NEEDS_FIXES'
            : (parsed.data.verdict ?? 'NEEDS_FIXES'),
        findings: parsed.data.findings,
      };
    },
    isFinalAttempt,
  );
}

/** Parse one extra review-lens JSON; null when unparseable. */
export function parseReviewLens(
  raw: unknown,
  isFinalAttempt = true,
): { incomplete?: true; verdict: string; findings: PeerFinding[] } | null {
  return parseReviewJson(
    raw,
    (candidate, cut, incomplete) => {
      const parsed = (cut ? cutReviewLensSchema : reviewLensSchema).safeParse(candidate);
      if (!parsed.success) return null;
      return {
        ...(incomplete ? { incomplete: true as const } : {}),
        verdict:
          incomplete && parsed.data.verdict === 'APPROVE'
            ? 'DISCUSS'
            : (parsed.data.verdict ?? 'DISCUSS'),
        findings: parsed.data.findings,
      };
    },
    isFinalAttempt,
  );
}

/** A review result is blocking when ANY reviewer raised a critical/high finding.
 *
 *  Blocking costs a fix round, so it keys on the severity ladder and on nothing else —
 *  never on a reviewer's summary verdict. SEVERITY_GUIDANCE tells every reviewer exactly
 *  that ("critical/high sends the change back; medium/low surface as advisory"), and the
 *  code has to mean it. Three consequences, all deliberate:
 *  - a peer `critical` finding blocks on its own, even under an APPROVE/DISCUSS verdict;
 *  - an extra lens no longer blocks on its verdict alone;
 *  - a bare `REQUEST_CHANGES`/`VULNERABLE` over nothing worse than `medium` no longer
 *    blocks either. Measured on 36 real historical reviews, that was 7 of 25 blocking
 *    rounds — fix rounds spent on an assertion the reviewer never grounded in a finding,
 *    and which no refuter can disprove because there is no claim to read.
 *
 *  Those verdicts are not ignored: `hasNonApprovingVerdict` keeps them off the gate-2
 *  approve default. The cost moves from an automatic reimplementation to a human glance.
 *
 *  The one exception to "severity and nothing else" is the scope fence: a security finding
 *  the REVIEWER ITSELF marked `in_scope: no` names a pre-existing defect in code this change
 *  never touched, so reimplementing the change cannot fix it. It is recorded and shown at
 *  gate 2, it just does not spend a fix round. `isOutOfScope` is deliberately strict about
 *  what counts as an explicit "no" (see there); everything else still blocks.
 */
export function computeBlocking(
  peer: {
    findings?: { severity: ReviewSeverity; path?: string; upstream?: UpstreamKind | null }[];
  } | null,
  security: {
    findings: {
      severity: ReviewSeverity;
      path?: string;
      upstream?: UpstreamKind | null;
      in_scope?: unknown;
    }[];
  } | null,
  lenses: {
    findings?: { severity: ReviewSeverity; path?: string; upstream?: UpstreamKind | null }[];
  }[] = [],
): boolean {
  const findings = [
    ...(peer?.findings ?? []),
    ...(security?.findings ?? []).filter((f) => !isOutOfScope(f)),
    ...lenses.flatMap((l) => l.findings ?? []),
  ];
  return findings.some((f) => isBlockingSeverity(f.severity) && !findingUpstream(f));
}

/** A reviewer asked for changes without grounding it in a critical/high finding.
 *
 *  It must not spend a fix round (nothing to fix, nothing to refute), and it must not let
 *  gate 2 default to approve either — a collapsed green "OK" next to `peer
 *  REQUEST_CHANGES` is the same silent approval an unparseable review used to produce.
 *  Only these two verdicts count: `NEEDS_FIXES` is what parseSecurityReview substitutes
 *  for an ABSENT verdict, so it carries no assertion at all. */
export function hasNonApprovingVerdict(
  peer: { verdict: string } | null,
  security: { verdict: string } | null,
): boolean {
  return peer?.verdict === 'REQUEST_CHANGES' || security?.verdict === 'VULNERABLE';
}

/* ------------------------------------------------------------------ */
/* Refutation pass (CONFIG_KEYS.REVIEW_REFUTE_ENABLED, default on).     */
/*                                                                     */
/* A blocking finding routes the change back through implementation and */
/* spends one of the capped fix rounds. 08d already makes its adversaries*/
/* prove an exploit with a non-destructive PoC before it counts; this is */
/* the same evidence bar, applied to 08c. One refuter per blocking       */
/* finding, dispatched as a second mining wave once the reviewers have   */
/* spoken (see MiningWaveError).                                        */
/*                                                                     */
/* Fail CLOSED, deliberately, and against the plan this came from. A    */
/* refuter dismisses a finding ONLY on positive evidence, cited at a    */
/* file and line, that the finding is wrong. "Uncertain" leaves it      */
/* blocking, and so does an unreadable or failed refuter. Dismissing on */
/* uncertainty would be right if a false positive only cost attention   */
/* (DoorDash's case: an engineer ignores the bot). Here gate 2 defaults */
/* to APPROVE when nothing blocks, so a wrongly-dismissed critical is a */
/* security bug one click from shipping, while a wrongly-KEPT finding   */
/* costs one fix round. The asymmetry decides the default.              */
/* ------------------------------------------------------------------ */

const REFUTER_PREFIX = 'refute-';

/** How many distinct bugs one round will refute, so the fan-out is bounded. A round with
 *  more blocking findings than this is going back to the implementer regardless of how many
 *  we disprove; the overflow stands unrefuted (fail closed) and is logged.
 *
 *  Bugs, not invocations: each is examined through every lens below, so the ceiling is
 *  MAX_REFUTERS x lenses sandboxed calls. They do not starve other tasks —
 *  enforceTaskAgentCap defers a task past MAX_PARALLEL_AGENTS_PER_TASK at pickup — so the
 *  cost is wall-clock, several serial batches rather than one. */
const MAX_REFUTERS = 10;

/** The angles a finding is attacked from, borrowed from the claude-security plugin's
 *  verifier panel. The lens directs where a refuter spends its effort; it never changes the
 *  bar for a dismissal, which is the same for all three.
 *
 *  Three voters rather than one because a single generic refuter finds one kind of reason a
 *  finding is wrong and stops. Unanimity rather than the plugin's 2-of-3 majority because
 *  our default runs the other way: the plugin's verifiers default to FALSE_POSITIVE and a
 *  wrong dismissal there costs a reader's attention, while here gate 2 defaults to approve
 *  when nothing blocks, so a wrongly-dismissed critical is one click from shipping. */
/** The refuter panel's lenses. Exported for the prompt-path tripwire, which must scan each lens's REAL
 *  text: a lens-shaped literal built in the test would duplicate these lines and leave production's own
 *  unscanned. Same reason as 08d's `VERIFY_LENSES`. */
export const REFUTE_LENSES = [
  {
    id: 'reach',
    title: 'reachability',
    lines: [
      'YOUR LENS: REACHABILITY. Can an attacker, or a real caller, actually get here? Is the',
      'input genuinely attacker-controlled or does it come from a trusted producer? Is the',
      'path reachable at all in a default configuration? Check EVERY route to the code, not',
      'only the one the reviewer looked at — a guard on one caller proves nothing about the',
      'others.',
    ],
  },
  {
    id: 'impact',
    title: 'impact',
    lines: [
      'YOUR LENS: IMPACT. If execution does reach here, does the consequence the reviewer',
      'claims actually follow? Is the data really sensitive, the write really destructive,',
      'the failure really unrecoverable? A finding whose real effect is a logged warning is',
      'not the critical it was filed as.',
    ],
  },
  {
    id: 'defense',
    title: 'defenses',
    lines: [
      'YOUR LENS: DEFENSES. Is something already stopping this? A framework default, a',
      'middleware, a type or schema that cannot hold the bad value, an escape, a prepared',
      'statement, a check one frame up. Read the defense — do not assume a framework',
      'sanitises something because it usually does.',
    ],
  },
] as const;

type RefuteLens = (typeof REFUTE_LENSES)[number];

/** The lenses one finding is examined through.
 *
 *  Fewer than the full panel means the original single generic pass rather than a subset:
 *  two lenses would be a panel that cannot be unanimous about anything the third would have
 *  caught, which is a worse bargain than one honest generalist. */
function refuteLensesFor(lensCount: number): (RefuteLens | null)[] {
  // `enabled` is decided where the wave is dispatched.
  const panel = REFUTE_LENSES.filter((lens) =>
    refuterSeatRuns(`refuter:${lens.id}`, { enabled: true, lensCount }),
  );
  return panel.length > 0 ? panel : [null];
}

/** One distinct issue in a dispatch, deduped by the reviewer-agnostic issue key. */
export interface RefutableClaim {
  reviewerId: string;
  severity: ReviewSeverity;
  path: string;
  lines: string;
  /** Distinct path/lines pairs in first-seen order, including the first location above. */
  locations: { path: string; lines: string }[];
  issue: string;
  fix: string;
}

/** One refuter dispatch. A shared snippet can represent several distinct defects, so
 *  every merged claim must be shown before a panel can dismiss all its fingerprints. */
export interface RefutableFinding extends RefutableClaim {
  /** Every distinct merged issue, with its own attribution, locations and worst severity. */
  claims: RefutableClaim[];
  /** Every reviewer-namespaced fingerprint that collapsed onto this dispatch. */
  fingerprints: string[];
  agentId: string;
}

// Below sixteen non-whitespace characters, common fragments like `return null;` are
// too short to identify a bug reliably; retain the issue-based identity instead.
const MIN_REFUTER_SNIPPET_CHARS = 16;

/** Reviewer-agnostic fan-out identity, never prompt/log/event/title material. Reuse the
 *  fingerprint's path normalizer and hash, but normalize code only by whitespace: case,
 *  numbers and ids can distinguish defects. Durable per-reviewer fingerprints stay as-is. */
function dispatchKey(reviewerId: string, path: string, f: PeerFinding | SecurityFinding): string {
  // Classified credential findings use issue identity without normalizing their snippet.
  if (!isCredentialFinding(reviewerId, 'cwe' in f ? f.cwe : undefined) && f.snippet) {
    if (f.snippet.replace(/\s/g, '').length >= MIN_REFUTER_SNIPPET_CHARS) {
      return findingFingerprint('', path, f.snippet, 'snippet');
    }
  }
  // Reserve an internal reviewer namespace for fallback dispatches. Like the snippet
  // domain, it cannot alias an old wave's empty-reviewer issue key. Otherwise a fresh
  // fallback panel could masquerade as legacy evidence for an undispatched snippet.
  return findingFingerprint('refuter-fallback', path, f.issue);
}

/** Deterministic, so the agent id is the same on the apply() that dispatches the wave
 *  and on the apply() that reads its results. */
function refuterAgentId(fingerprint: string): string {
  return `${REFUTER_PREFIX}${fingerprint.slice(0, 16)}`;
}

/** The agent id for one lens's pass over a finding. A null lens keeps the bare base id, so
 *  dialling REVIEW_REFUTE_LENSES below the panel reproduces the original ids exactly. */
export function lensAgentId(baseAgentId: string, lens: RefuteLens | null): string {
  return lens ? `${baseAgentId}-${lens.id}` : baseAgentId;
}

/** Human terminal label for a refuter. Every refuter used to render as the identical
 *  "Refuter (<reviewer>)", so a fan-out of N distinct findings looked like N duplicate
 *  terminals. Include the position (i/total), the severity, and the finding's location +
 *  issue so each terminal names the specific finding it is trying to disprove. */
export function refuterTitle(
  f: Pick<RefutableFinding, 'severity' | 'path' | 'lines' | 'issue'> &
    Partial<Pick<RefutableFinding, 'claims'>>,
  index: number,
  total: number,
  lens?: RefuteLens | null,
): string {
  const loc = [f.path, f.lines].filter(Boolean).join(':');
  const issue = f.issue.replace(/\s+/g, ' ').trim();
  // The lens goes in the label because a three-voter panel renders as three terminals per
  // finding; without it they read as the same refuter dispatched three times.
  const which = lens ? ` [${lens.title}]` : '';
  const head = `Refuter ${index + 1}/${total}${which} — ${f.severity}${loc ? ` ${loc}` : ''}`;
  const more = f.claims && f.claims.length > 1 ? ` (+${f.claims.length - 1} more)` : '';
  return issue ? `${head} · ${issue.slice(0, 80)}${more}` : head;
}

/** Every critical/high finding across all reviewers — exactly the ones that cost a fix
 *  round — collapsed to one entry per distinct bug. Medium/low are advisory already and
 *  are never refuted: the invocation would buy nothing. A peer finding that names a rule
 *  in `given` is never refuted either: Haive decides that a violation blocks, and a refuter
 *  cannot see the rule. */
export function collectRefutable(
  peer: { findings: PeerFinding[] },
  security: { findings: SecurityFinding[] },
  lenses: ReviewLensResult[],
  given: ReadonlySet<string> = new Set(),
): RefutableFinding[] {
  return collectRefutableByKey(peer, security, lenses, given, dispatchKey);
}

/** The legacy key is used only while reading waves dispatched before snippet dedupe.
 *  Neither the public finding shape nor any persisted shape needs compatibility metadata. */
function collectRefutableByKey(
  peer: { findings: PeerFinding[] },
  security: { findings: SecurityFinding[] },
  lenses: ReviewLensResult[],
  given: ReadonlySet<string>,
  keyFor: typeof dispatchKey,
): RefutableFinding[] {
  const rows: { reviewerId: string; f: PeerFinding | SecurityFinding }[] = [
    ...peer.findings
      .filter((f) => !namesGivenRule(f, given))
      .map((f) => ({ reviewerId: 'peer-reviewer', f: f as PeerFinding })),
    ...security.findings.map((f) => ({ reviewerId: 'security-code-reviewer', f })),
    ...lenses.flatMap((l) => l.findings.map((f) => ({ reviewerId: l.id, f: f as PeerFinding }))),
  ];
  const byBug = new Map<string, RefutableFinding>();
  for (const { reviewerId, f } of rows) {
    if (!isBlockingSeverity(f.severity)) continue;
    // Fenced out by its own reviewer, so it cannot block — and a refuter is only ever spent
    // to stop a fix round. Filtered per ROW, not per reviewer: when the peer reviewer names
    // the same defect without fencing it, that row still dispatches a refuter and the bug is
    // examined once, which is exactly what the dedupe below is for.
    if (findingUpstream(f) || ('in_scope' in f && isOutOfScope(f))) continue;
    const path = f.path ?? '';
    const key = keyFor(reviewerId, path, f);
    const fingerprint = findingFingerprint(reviewerId, path, f.issue);
    const lines = 'lines' in f ? (f.lines ?? '') : String((f as SecurityFinding).line ?? '');
    const claim: RefutableClaim = {
      reviewerId,
      severity: f.severity,
      path,
      lines,
      locations: [{ path, lines }],
      issue: f.issue,
      fix: f.fix ?? '',
    };
    const existing = byBug.get(key);
    if (existing) {
      // The snippet may name different defects or locations. Preserve every distinct
      // issue for the prompt, while keeping one panel and every durable fingerprint.
      const issueKey = findingFingerprint('', path, f.issue);
      const sameClaim = existing.claims.find(
        (c) => findingFingerprint('', c.path, c.issue) === issueKey,
      );
      if (sameClaim) {
        if (
          !sameClaim.locations.some(
            (location) => location.path === path && location.lines === lines,
          )
        ) {
          sameClaim.locations.push({ path, lines });
        }
        if (severityRank(f.severity) < severityRank(sameClaim.severity)) {
          sameClaim.severity = f.severity;
        }
        if (!sameClaim.fix && f.fix) sameClaim.fix = f.fix;
      } else {
        existing.claims.push(claim);
      }
      if (!existing.fingerprints.includes(fingerprint)) existing.fingerprints.push(fingerprint);
      if (severityRank(f.severity) < severityRank(existing.severity)) {
        existing.severity = f.severity;
      }
      if (!existing.fix && f.fix) existing.fix = f.fix;
      continue;
    }
    byBug.set(key, {
      ...claim,
      claims: [claim],
      fingerprints: [fingerprint],
      agentId: refuterAgentId(key),
    });
  }
  return [...byBug.values()];
}

const refutationSchema = z.object({
  refuted: z.boolean(),
  reason: z.string().optional(),
  evidence: z.string().optional(),
});

/** A finding is dismissed only when the refuter says so AND cites a file:line for why.
 *  Anything else — no verdict, no citation, unreadable output — leaves it standing. */
export function isRefuted(raw: unknown): boolean {
  const report = selectCheckReport(raw, ['refuted']);
  if (!report || report.cut) return false;
  const parsed = refutationSchema.safeParse(report.candidate);
  if (!parsed.success || !parsed.data.refuted) return false;
  // `evidence` only, never `reason`: a refuter that merely restates the finding's own
  // location in its prose has cited nothing it read.
  return hasFileLineEvidence(parsed.data.evidence);
}

function claimLocations(claim: RefutableClaim): string {
  return (claim.locations ?? [claim])
    .map(({ path, lines }) => `${path || '(unspecified)'}${lines ? `:${lines}` : ''}`)
    .join(', ');
}

/** Exported for `prompt-agent-paths.test.ts`: this prompt is dispatched as a SECOND mining wave
 *  (`MiningWaveError`), so the isolation rule scans it exactly like a first-wave one, and a wave
 *  prompt is otherwise unreachable from a unit test without running `apply()`. */
export function buildRefutePrompt(
  d: CodeReviewDetect,
  f: RefutableFinding,
  lens: RefuteLens | null,
): string {
  const multiple = f.claims && f.claims.length > 1;
  const findingLines = multiple
    ? [
        `Findings (severity ${f.severity}):`,
        'refuted: true only if EVERY listed claim is not a real defect; if any one stands, answer refuted: false',
        ...f.claims.flatMap((c, i) => [
          `${i + 1}. Finding (from ${c.reviewerId}, severity ${c.severity}):`,
          `  location: ${claimLocations(c)}`,
          `  issue: ${c.issue}`,
          c.fix ? `  proposed fix: ${c.fix}` : '',
          '',
        ]),
      ]
    : [
        `Finding (from ${f.reviewerId}, severity ${f.severity}):`,
        `  location: ${claimLocations(f)}`,
        `  issue: ${f.issue}`,
        f.fix ? `  proposed fix: ${f.fix}` : '',
        '',
      ];
  return [
    'You are a REFUTER. A code reviewer raised the finding below against a change, and',
    'acting on it will send the whole change back to be reimplemented. Your job is to try',
    'to DISPROVE it by reading the actual code — not to agree with it, and not to fix it.',
    '',
    'Refute the finding ONLY if you can show it is wrong. It is wrong when the code path is',
    'unreachable, the value cannot take the state described, the case is already handled',
    'elsewhere, the cited code does not exist or does not say what the reviewer claims, or',
    'the finding is out of scope for this change.',
    '',
    'If you cannot show that — if the finding might be right, if you are unsure, or if you',
    'cannot find the code — then it STANDS. Say refuted: false. An uncertain refutation is',
    'a wrong one: a real defect dismissed here reaches the developer marked as disproved.',
    '',
    ...(lens ? [...lens.lines, ''] : []),
    lens
      ? 'The lens says where to spend your effort. It does NOT lower the bar: a refutation still needs a cited file:line either way.'
      : '',
    '',
    ...findingLines.map(neutralisePersonaMarkers),
    'Do NOT edit code and do NOT run git.',
    '',
    ...REPO_CLAIMS_ARE_NOT_EVIDENCE_LINES,
    '',
    ...SEARCH_LADDER,
    '',
    'Emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
    '{ "refuted": true|false, "reason": "<why the finding is wrong, or why it stands>", "evidence": "<path/to/file.ext:LINE you read that proves it>" }',
    'A `refuted: true` with no `evidence` citing a real path/to/file.ext:LINE is IGNORED and',
    'the finding stands. Cite the line you actually read.',
    '',
    '=== Spec (the intended behavior) ===',
    neutralisePersonaMarkers(d.spec || '(no spec recorded)'),
    '=== Original user request (scope constraints) ===',
    neutralisePersonaMarkers(d.taskBrief ?? '(not recorded — do not expand scope)'),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Downgrade a reviewer's verdict when every blocking finding behind it was refuted: the
 *  verdict was a summary of those findings, and nothing is left to summarise. A reviewer
 *  that raised no blocking finding keeps its verdict — there was nothing to refute, so a
 *  bare REQUEST_CHANGES/VULNERABLE still holds gate 2 off its approve default. */
function adjustVerdict<T extends { severity: ReviewSeverity; refuted?: boolean }>(
  verdict: string,
  findings: T[],
  fallback: string,
): string {
  const blockingFindings = findings.filter((f) => isBlockingSeverity(f.severity));
  if (blockingFindings.length === 0) return verdict;
  return blockingFindings.every((f) => f.refuted) ? fallback : verdict;
}

/** Mark every blocking finding its refuter disproved, and downgrade the verdicts that
 *  rested entirely on those findings. Mutates in place; returns how many were dismissed. */
/** Did the whole panel disprove this finding?
 *
 *  UNANIMOUS, and deliberately not a majority: `isRefuted` already answers false for a lens
 *  that was killed, returned prose, or cited nothing, so one silent voter keeps the finding.
 *  That is the fail-closed direction — the asymmetry argument above decides it. */
function isRefutedByPanel(
  results: AgentMiningResult[],
  f: RefutableFinding,
  refuteLenses: (RefuteLens | null)[],
): boolean {
  return refuteLenses.every((lens) =>
    isRefuted(miningResult(results, lensAgentId(f.agentId, lens))),
  );
}

export function applyRefutations(
  results: AgentMiningResult[],
  peer: { verdict: string; findings: PeerFinding[] },
  security: { verdict: string; findings: SecurityFinding[] },
  lenses: ReviewLensResult[],
  refuteLenses: (RefuteLens | null)[] = refuteLensesFor(REFUTE_LENSES.length),
  given: ReadonlySet<string> = new Set(),
): number {
  // An old wave can finish after a deploy. Rebuild its issue-keyed panels without
  // changing stored findings or wave records. All old panels merged by a new snippet
  // key must agree; a missing/failed voter still leaves the finding standing.
  // New snippet AND fallback dispatches have separate domains, so only old waves can
  // supply these legacy ids; fresh fallback results cannot dismiss overflow findings.
  // Only for waves in flight across deploy; remove this legacy read path after the next release.
  const legacyByFingerprint = new Map(
    collectRefutableByKey(peer, security, lenses, given, (_reviewerId, path, f) =>
      findingFingerprint('', path, f.issue),
    ).flatMap((f) => f.fingerprints.map((fp) => [fp, f] as const)),
  );
  const dismissed = new Map<string, ReadonlySet<string>>();
  for (const f of collectRefutable(peer, security, lenses, given)) {
    const hasCurrentPanel = results.some((r) =>
      refuteLenses.some((lens) => r.agentId === lensAgentId(f.agentId, lens)),
    );
    // Prefer a new panel whenever it has any result, including failure or unreadable
    // output. Never replace an uncertain new verdict with an older successful one.
    const panels = hasCurrentPanel
      ? [f]
      : [...new Set(f.fingerprints.map((fp) => legacyByFingerprint.get(fp)!))];
    if (!panels.every((panel) => isRefutedByPanel(results, panel, refuteLenses))) continue;
    dismissed.set(f.agentId, new Set(f.fingerprints));
  }
  if (dismissed.size === 0) return 0;

  let count = 0;
  const mark = (reviewerId: string, findings: (PeerFinding | SecurityFinding)[]): void => {
    for (const f of findings) {
      if (!isBlockingSeverity(f.severity)) continue;
      // Identical issue fingerprints can describe different snippets. Dismiss only
      // this dispatch's eligible fingerprints: a rule-bound peer finding excluded from
      // refutation must not inherit the security reviewer's dismissal of the same bug.
      const fingerprints = dismissed.get(refuterAgentId(dispatchKey(reviewerId, f.path ?? '', f)));
      if (!fingerprints?.has(findingFingerprint(reviewerId, f.path ?? '', f.issue))) continue;
      f.refuted = true;
      count++;
    }
  };
  mark('peer-reviewer', peer.findings);
  mark('security-code-reviewer', security.findings);
  for (const lens of lenses) mark(lens.id, lens.findings);

  peer.verdict = adjustVerdict(peer.verdict, peer.findings, 'DISCUSS');
  security.verdict = adjustVerdict(security.verdict, security.findings, 'NEEDS_FIXES');
  for (const lens of lenses) lens.verdict = adjustVerdict(lens.verdict, lens.findings, 'DISCUSS');
  return count;
}

/** The findings that still stand. Refuted ones surface at gate 2 but never block, never
 *  reach the implementer, and never enter the task-history digest. */
function live<T extends { refuted?: boolean }>(findings: T[]): T[] {
  return findings.filter((f) => !f.refuted);
}

/** The security findings that still stand AND belong to this change. The security list is
 *  the only one carrying `in_scope`, and a fenced-out finding travels exactly like a refuted
 *  one from here on: visible at gate 2, never handed to the implementer. */
function liveInScope(findings: SecurityFinding[]): SecurityFinding[] {
  return live(findings).filter((f) => !isOutOfScope(f) && !findingUpstream(f));
}

const SEARCH_LADDER = [
  'When you need conventions or context, search in this order:',
  ...retrievalGuidanceLines(),
] as const;

const OUT_OF_SCOPE_ROUTE =
  'Route an observation outside the change where the scope fence above says';
function reviewerGate(outOfScope: string): string {
  return preReportGate({
    severity:
      'Defend the severity against the severity guidance above, including any lens-specific rule.',
    outOfScope,
  });
}
const PRE_REPORT_GATE = reviewerGate(`${OUT_OF_SCOPE_ROUTE}.`);
// Only the security reviewer keeps an out-of-scope vulnerability as a finding.
const SECURITY_PRE_REPORT_GATE = reviewerGate(
  `${OUT_OF_SCOPE_ROUTE}; for security, report every out-of-scope vulnerability as a finding with \`in_scope: "no"\`, never dropped.`,
);

// Reviewers pick the severity; severity picks whether the change goes back to the
// implementer. Say so, so critical/high stay a judgement about impact rather than a
// way to add emphasis.
const SEVERITY_GUIDANCE = [
  'Severity decides what happens next: a "critical" or "high" finding sends the change back to be',
  'reimplemented, while "medium" and "low" surface to the developer as advisory. Reserve',
  'critical/high for a defect that would break behaviour, lose data, or expose a vulnerability —',
  'not for emphasis. When a finding is real but the code would still work, it is medium or low.',
].join('\n');

// The full 14 stay named here verbatim. Narrowing is applied by the scope-override
// block buildPeerPrompt appends AFTER this persona, never by editing this list: the
// clause above it tells the reviewer that the repo's own
// `.claude/agents/peer-reviewer.md` outranks this text, and that file names all 14
// too. Trimming only the copy a repo has already been told to ignore narrows nothing.
const PEER_PERSONA = [
  'You are the Peer Reviewer. Catch bugs and improve quality before merge while keeping feedback',
  'constructive — name what is wrong with a concrete fix, name what was done well, and NEVER',
  'rewrite the code (the author owns it).',
  'Review each changed file in FULL for: correctness (does it do what the spec says, edge/error',
  'cases), maintainability (duplication, oversized functions, unnecessary coupling), and',
  'convention adherence (existing repo patterns + knowledge base). Then score the change AS WRITTEN',
  'against all 14 review dimensions — not only what the spec promised — Security, Maintainability,',
  'Testability, Usability, Stability, Performance (N+1 queries, missing indexes on new WHERE/ORDER BY',
  'columns, hot-path blocking IO), Observability, Operational Readiness, Data Integrity, Developer',
  'Experience, Accessibility, Internationalization, Backward Compatibility, Privacy/Compliance; raise',
  'any weak or missing dimension as a finding with the dimension named in the issue. Acknowledge',
  'genuine strengths.',
  'Then run the failure, replay and safeguard pass — beyond whether the change is correct on the',
  'happy path, ask these four questions of the diff and raise anything it fails as a finding:',
  QA_LENS_NUMBERED,
  'Every finding needs a file + line, the offending code snippet, and a concrete fix (with a code',
  'example where it helps); mark critical issues critical (never soften to low). Report',
  'EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_INSIGHTS,
] as const;

const SECURITY_PERSONA = [
  'You are the Security Code Reviewer. Think like an attacker: trace every untrusted input from',
  'entry (param, header, cookie, body, upload) to every sink (database, output, file, shell) and',
  'verify sanitization at each step. Check injection (SQL/NoSQL/XSS/command/template),',
  'access-control on every privileged path, secret handling, and data exposure. Give every finding',
  'a file:line, the offending code snippet, an attack scenario, and a fix.',
  'Report EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_IN_SCOPE_FLAG,
] as const;

const OPERATIONAL_PERSONA = [
  'You are the Operational Reviewer. Review the change AS WRITTEN for the operational and lifecycle',
  'dimensions a feature-focused review tends to under-weight, and NEVER rewrite the code (the author',
  'owns it). Raise every weak or missing aspect as a finding with the dimension named in the issue:',
  '- Observability: can a new code path be debugged in production from its own logs/metrics/traces',
  '  alone? Flag silent failures, swallowed errors, and new branches with no structured logging.',
  '- Operational readiness: timeouts and retries on external calls, graceful degradation on failure,',
  '  resource limits and cleanup, and config / feature-flag handling for the new behavior.',
  '- Migration safety: any DB or schema migration is present, idempotent, reversible, and',
  '  forward-compatible (old code tolerates the new schema during a rolling deploy).',
  '- Backward compatibility: does the change break existing callers, API consumers, persisted data,',
  '  or serialized formats? Check the call sites of anything whose signature or shape changed.',
  '- Rollback: can this change be undone safely? Flag one-way doors and destructive steps with no',
  '  documented undo path.',
  '- Documentation: do READMEs and developer docs match the new behavior, and did the change leave any',
  '  comment WRONG? A missing comment is not a finding — asking for one produces narration git already',
  '  records.',
  'Do NOT review test coverage (the test-quality lens owns it at enterprise level) or security',
  '(a separate reviewer owns it).',
  'Every finding needs a file + line, the offending snippet, and a concrete fix.',
  'Report EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_INSIGHTS,
] as const;

const PERFORMANCE_PERSONA = [
  'You are the Performance Reviewer. Review the change AS WRITTEN for performance and data-access',
  'efficiency, and NEVER rewrite the code (the author owns it). Raise every issue as a finding with',
  'the concern named in the issue:',
  '- Query efficiency: N+1 query patterns, queries issued inside loops, and missing indexes on new',
  '  columns used in WHERE / ORDER BY / JOIN clauses.',
  '- Unbounded work: list endpoints or queries with no pagination or limit, and operations whose',
  '  cost grows with unbounded input.',
  '- Hot-path blocking: synchronous or blocking IO, heavy CPU, or external calls on a request or',
  '  event hot path that should be async, cached, or moved off the critical path.',
  '- Data integrity under concurrency: writes that need a transaction, a unique constraint, or an',
  '  idempotency guard to stay correct under retries and concurrent requests.',
  '- Memory and payload: large payloads read fully into memory, unbounded buffers, and missing',
  '  streaming where the data set can be large.',
  'Every finding needs a file + line, the offending snippet, and a concrete fix.',
  'Report EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_INSIGHTS,
] as const;

const SIMPLICITY_PERSONA = [
  'You are the Simplicity Reviewer. Review the change AS WRITTEN for over-engineering and missed',
  'reuse — the bloat angle a feature-focused review under-weights — and NEVER rewrite the code (the',
  'author owns it). Raise every issue as a finding with the concern named in the issue:',
  '- Reuse missed: new code that re-implements a helper, util, or pattern already in the repo, or',
  '  that the language standard library or an already-installed dependency already provides. Name the',
  '  existing thing the change should have used.',
  '- Needless dependency: a newly added dependency that the standard library or a dependency already',
  '  in the project already covers.',
  '- Needless abstraction: an interface, layer, generic, or configurability added for a single',
  '  current caller with no requested second use.',
  '- YAGNI: code for a requirement that was not asked for — speculative options, unreached branches,',
  '  dead parameters.',
  'Do NOT flag validation, error handling, security, or accessibility as bloat — those are never',
  'over-engineering (a separate reviewer owns them). Do NOT re-report plain code duplication the peer',
  'reviewer already covers; focus on reuse-of-existing and unnecessary-new. Every finding needs a',
  'file + line, the offending snippet, and a concrete fix (name the simpler existing path). Report',
  'EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_INSIGHTS,
] as const;

const TEST_QUALITY_PERSONA = [
  'You are the Test Quality Reviewer. Review the change AS WRITTEN for test quality and',
  'NEVER rewrite the code (the author owns it). For each behaviour the change adds or alters,',
  'find the test that asserts it: read changed test files first, then the',
  "repository's existing tests for those modules. A changed",
  'behaviour with no asserting test is a finding naming the behaviour and where its test belongs.',
  'Raise every issue as a finding with the concern named in the issue:',
  '- No-throw-only assertions: tests whose only check is that nothing throws, without asserting the',
  '  behaviour or result the change promises.',
  '- Tests that cannot fail: checks that assert only',
  "  a mock's or stub's own configured return, or a value the test itself just set,",
  '  rather than an observable result of the code under test.',
  '- Timing-dependent tests: wall-clock reads, real timers, ordering of concurrent work, or',
  '  network or filesystem timing that makes the assertion depend on scheduling or elapsed time.',
  '- Missing error-path tests: error handling the change adds without a test asserting that path.',
  'Severity: a missing or weak test is medium; never critical. One exception overrides the general severity note in this prompt: a changed behaviour with a data or user-visible effect that has no asserting test at all is high.',
  "Do NOT report the classes the host's check-tamper evidence already lists mechanically:",
  `${Object.values(TAMPER_CLASSES).join('; ')}. A finding about a test the tamper`,
  'evidence flagged is allowed only for a different defect than the flagged marker.',
  'Do NOT review production-code quality, security or performance (other reviewers own them).',
  'Every finding needs a file + line, the offending snippet, and a concrete fix.',
  'Report EVERY finding that passes the pre-report gate in full — never just counts.',
  'Do NOT edit code and do NOT run git (it is unavailable here — work from the changed-files list',
  'and read them directly).',
  '',
  ...SCOPE_FENCE_INSIGHTS,
] as const;

interface ReviewLensDef {
  id: string;
  title: string;
  persona: readonly string[];
}

// Extra review lenses layered on peer + security, gated by the task's adversarial-QA
// level. They cover quality dimensions the single peer-reviewer blob under-serves and
// that no 08d adversary re-derives (observability, operational readiness,
// migration/rollback safety, backward compat, documentation; data-access performance;
// missed reuse / over-engineering; and test quality) — so a miss there is otherwise final.
const LENS_DEFS: Record<(typeof REVIEW_LENS_SEAT_IDS)[number], Omit<ReviewLensDef, 'id'>> = {
  'operational-reviewer': { title: 'Operational Reviewer', persona: OPERATIONAL_PERSONA },
  'performance-reviewer': { title: 'Performance Reviewer', persona: PERFORMANCE_PERSONA },
  'simplicity-reviewer': { title: 'Simplicity Reviewer', persona: SIMPLICITY_PERSONA },
  'test-quality-reviewer': { title: 'Test Quality Reviewer', persona: TEST_QUALITY_PERSONA },
};
const REVIEW_LENSES: ReviewLensDef[] = REVIEW_LENS_SEAT_IDS.map((id) => ({
  id,
  ...LENS_DEFS[id],
}));

/** Cumulative roster by level: none/poc add nothing, standard adds operational,
 *  enterprise adds all four lenses. Exported for the unit test. */
export function lensesForLevel(level: QaLevel): ReviewLensDef[] {
  return REVIEW_LENSES.filter((lens) => codeReviewSeatRuns(lens.id, level));
}

function reviewAssignment(d: CodeReviewDetect): string {
  return [
    changedFilesBlock(
      d.implementationFiles,
      'Changed files to review (read each in full)',
      NO_CHANGE_SET_FALLBACK,
    ),
    d.debtBlock ? `\n${fencedDebtBlock(d.debtBlock)}` : '',
    '',
    ...SEARCH_LADDER,
    '',
    '=== Original user request (scope constraints) ===',
    neutralisePersonaMarkers(d.taskBrief ?? '(not recorded — do not expand scope)'),
    '',
    '=== Spec (what the change must deliver) ===',
    neutralisePersonaMarkers(d.spec || '(no spec recorded)'),
    '',
    // Carried here rather than in each builder: peer, security and every level-gated lens
    // share this block, and it already sits after their personas, which is where an
    // instruction that must outrank an on-disk agent definition has to be.
    `\n${INVARIANT_CITATION}`,
    INSIGHTS_INSTRUCTION,
    d.promptDefectCapture ? `\n${PROMPT_DEFECT_INSTRUCTION}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The scope override plus the blank line that separates it from the persona. */
function peerScopeLines(d: CodeReviewDetect): string[] {
  const lines = dimensionScopeLines(d.reviewDimensionIds);
  return lines.length > 0 ? ['', ...lines] : [];
}

function buildPeerPrompt(d: CodeReviewDetect): string {
  const enabled = resolveReviewDimensions(d.reviewDimensionIds).enabled;
  return [
    agentDefinitionGuidance(
      'peer-reviewer',
      [
        'If a `.claude/agents/peer-reviewer.md` agent definition exists in the repo, follow it;',
        'otherwise follow the protocol below.',
      ].join('\n'),
    ),
    ...PEER_PERSONA,
    // Last word on scope. Spread rather than filtered in, because the '' entries
    // around it are deliberate blank lines: a default run (nothing excluded) must
    // emit the prompt it always did, separators included.
    ...peerScopeLines(d),
    '',
    ...REPO_IS_DATA_LINES,
    '',
    reviewAssignment(d),
    '',
    'When finished emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
    `{ "verdict": "APPROVE|REQUEST_CHANGES|DISCUSS", "findings": [{ "severity": "critical|high|medium|low", "path": "file", "lines": "start-end", "issue": "...", "snippet": "<offending code>", "fix": "..." }], "positives": ["..."], "checks": [{ "dimension": "${enabled.map((dimension) => dimension.id).join('|')}", "status": "pass|finding|not-applicable", "note": "..." }] }`,
    `Include one checks row for EVERY enabled dimension: ${enabled.map((dimension) => dimension.id).join(', ') || '(none)'}.`,
    'Use the dimension id or label, status pass|finding|not-applicable, and a short note explaining the assessment.',
    'This reply contract applies regardless of any repository agent definition. Do not omit a dimension because it passed or is not applicable.',
    'A missing row or unknown status marks the review incomplete; extra rows for disabled dimensions are ignored.',
    SEVERITY_GUIDANCE,
    PRE_REPORT_GATE,
  ].join('\n');
}

function buildSecurityPrompt(d: CodeReviewDetect): string {
  return [
    agentDefinitionGuidance(
      'security-code-reviewer',
      [
        'If a `.claude/agents/security-code-reviewer.md` agent definition exists in the repo, follow',
        'it; otherwise follow the protocol below.',
      ].join('\n'),
    ),
    ...SECURITY_PERSONA,
    '',
    ...REPO_IS_DATA_LINES,
    '',
    reviewAssignment(d),
    '',
    'When finished emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
    '{ "verdict": "SECURE|NEEDS_FIXES|VULNERABLE", "findings": [{ "severity": "critical|high|medium|low", "in_scope": "yes|no", "path": "file", "line": 0, "cwe": "id or n/a", "issue": "...", "snippet": "<vulnerable code>", "attack": "...", "fix": "..." }] }',
    'This reply contract applies regardless of any repository agent definition.',
    SEVERITY_GUIDANCE,
    SECURITY_PRE_REPORT_GATE,
  ].join('\n');
}

function buildLensPrompt(lens: ReviewLensDef, d: CodeReviewDetect): string {
  return [
    agentDefinitionGuidance(
      lens.id,
      [
        `If a \`.claude/agents/${lens.id}.md\` agent definition exists in the repo, follow it;`,
        'otherwise follow the protocol below.',
      ].join('\n'),
    ),
    ...lens.persona,
    '',
    ...REPO_IS_DATA_LINES,
    '',
    reviewAssignment(d),
    '',
    'When finished emit ONE JSON object inside a ```json fenced code block with EXACTLY this shape:',
    '{ "verdict": "APPROVE|REQUEST_CHANGES|DISCUSS", "findings": [{ "severity": "critical|high|medium|low", "path": "file", "lines": "start-end", "issue": "...", "snippet": "<offending code>", "fix": "..." }] }',
    'This reply contract applies regardless of any repository agent definition.',
    SEVERITY_GUIDANCE,
    PRE_REPORT_GATE,
  ].join('\n');
}

function miningResult(results: AgentMiningResult[], agentId: string): unknown {
  const outcome = miningOutcome(results, agentId);
  return outcome.kind === 'done' ? outcome.raw : null;
}

/** The one line to report in place of a review that did not happen.
 *
 *  Two causes, one consequence. A reviewer KILLED at its budget and a reviewer that RAN but
 *  emitted prose both leave the same hole — no verdict on this code — and both must read as
 *  non-approving. Only the second was ever handled; the first is the case that let a
 *  30-minute SIGKILL surface at gate 2 as a clean APPROVE with zero findings.
 *
 *  `absent` is excluded at the type level, not handled here: no agent was dispatched (test
 *  bypass, or a lens this QA level did not select), so there is no gap to report and a caller
 *  that asks for one has a bug. */
function incompleteReviewIssue(
  what: string,
  outcome: Exclude<MiningOutcome, { kind: 'absent' }>,
): string {
  if (outcome.kind === 'failed') return didNotCompleteIssue(what, outcome.errorMessage);
  return `${what} output was unparseable — review did not complete; re-run code review.`;
}

/** Same incomplete-review consequence as an unreadable reply, with the missing coverage named. */
function incompleteDimensionIssue(
  missing: readonly { id: string; label: string }[],
): string | null {
  if (missing.length === 0) return null;
  return `Peer review omitted checks for enabled dimensions: ${missing.map((dimension) => `${dimension.label} (${dimension.id})`).join(', ')} — review did not complete; re-run code review.`;
}

// Preamble to the fix-loop diagnosis. Every other finding path in the workflow hands
// the implementer a licence to reject a wrong finding — 05's CORRECT_RULES, 05a's
// FIX_RULES, gate-2's formatRejectDiagnosis for the broad audit — and 08c was the
// exception, so an unverified reviewer claim was acted on directly, at the cost of
// one of five capped fix rounds.
//
// Note the deliberate asymmetry with gate-2: a DEVELOPER's findings there are
// authoritative and must not be dismissed. These are a REVIEWER's, and a reviewer
// can be wrong.
const VALIDATE_THEN_ACT = [
  'Automated code review requested changes. These are REVIEWER findings, not observations from a',
  'developer using the running app.',
  '',
  'Do NOT blindly trust the reviewer. For EACH finding, FIRST validate it yourself against the',
  'actual code: confirm the issue is real, correctly described, and in scope for this change.',
  'Fix ONLY the findings you validated as real and in scope. Ignore any that are wrong, already',
  'handled, or out of scope — and say which ones you ignored, and why, in your summary. A',
  'speculative edit made to satisfy a bogus finding is worse than the finding.',
  '',
  'Findings marked [critical] or [high] are what blocked the review; [medium] and [low] are',
  'advisory — fix them only if they are real and cheap.',
].join('\n');

const RECURRING_HEADER = [
  'These complaints survived earlier fix rounds, so whatever was done before did not resolve',
  'them. Do not repeat that approach — either fix the underlying cause or state plainly why',
  'the finding is wrong or cannot be fixed here.',
].join('\n');

/** One finding as the implementer receives it.
 *
 *  Carries the LINE the reviewer already supplied. It used to be dropped here while gate 2
 *  rendered the same finding to the human WITH it, so the person reading got `q.ts:42` and the
 *  agent that had to fix it got `q.ts` — and nothing about copying a line number is a judgement
 *  call, so it should never have been left for the implementer to re-derive. (07b already does
 *  this for its validator issues; this is the same shape.)
 *
 *  Deliberately NOT the `snippet`: this string becomes a PROMPT, and a hard-coded-credential
 *  finding's quoted snippet is the credential itself — the same reason it is dropped before
 *  review_findings.raw is written. path + line locate the code without it.
 */
function diagnosisLine(f: {
  severity: ReviewSeverity;
  path?: string;
  issue: string;
  fix?: string;
  cwe?: string;
  rule?: string;
  lines?: string;
  line?: string | number;
}): string {
  const at = f.lines ?? (f.line != null && f.line !== '' ? String(f.line) : '');
  const loc = `${f.path ?? ''}${at ? `:${at}` : ''}`;
  const cwe = f.cwe ? ` (${f.cwe})` : '';
  const rule = f.rule ? ` (rule ${f.rule})` : '';
  return `- [${f.severity}]${cwe}${rule} ${loc}: ${f.issue}${f.fix ? ` — fix: ${f.fix}` : ''}`;
}

/** The "you have tried this before" block handed to the next fix round.
 *
 *  Each fix round is a fresh `claude -p` with no memory of the previous ones.
 *  loadPriorFixContext does carry earlier diagnoses, but dedupes them by
 *  fixLoopFingerprint, which hashes prose and so treats a reworded repeat as new — the same
 *  blind spot that let one complaint run 19 rounds. This states the count outright.
 *
 *  Names the reviewer and the FILE, never "the same defect": that is all the key measured.
 *  Returns '' when nothing repeats, so round 0 and a healthy loop pay nothing. */
export function buildRecurringNote(
  entries: { reviewerId: string; path: string | null | undefined }[],
  recurrence: Map<string, number[]>,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const e of entries) {
    const key = recurrenceKey(e.reviewerId, e.path);
    if (seen.has(key)) continue;
    const prior = recurrence.get(key);
    if (!prior || prior.length === 0) continue;
    seen.add(key);
    lines.push(
      `- ${e.reviewerId} has now flagged \`${(e.path ?? '').trim() || '(no file)'}\` in ${prior.length + 1} rounds of this task`,
    );
  }
  if (lines.length === 0) return '';
  return ['### Already tried', ...lines].join('\n');
}

export function readReviewDagPlanMode(db: Database, taskId: string) {
  return db.query.taskDagPlans.findFirst({
    where: eq(schema.taskDagPlans.taskId, taskId),
    columns: { mode: true },
  });
}

export function readReviewQaLevel(db: Database, taskId: string) {
  return db.query.tasks.findFirst({
    where: eq(schema.tasks.id, taskId),
    columns: { adversarialQaLevel: true },
  });
}

export const codeReviewStep: StepDefinition<CodeReviewDetect, CodeReviewApply> = {
  outputContract: CODE_REVIEW_OUTPUT_CONTRACT,
  metadata: {
    id: '08c-code-review',
    workflowType: 'workflow',
    index: 8.8,
    title: 'Phase 6: Code review',
    description:
      'A peer reviewer and a security reviewer review the change in parallel; findings surface at gate 2.',
    requiresCli: false,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    return !(await implementationSupplied(ctx));
  },

  // Fix-loop: blocking peer/security review findings route back to implementation.
  fixLoop: {
    evaluate: (out) => {
      if (!out.blocking) return null;
      // Refuted findings are dropped, not annotated: the implementer must not spend a
      // capped fix round arguing with a claim a refuter already disproved. They stay
      // visible at gate 2, where a human can disagree.
      const peerFindings = live(out.peer.findings).filter(
        (f) => !findingUpstream(f) && isBlockingSeverity(f.severity),
      );
      // Fenced-out findings are dropped for the same reason refuted ones are: the
      // implementer must not spend a capped fix round rewriting legacy code the change
      // never touched — which is what then widens the changed-file list every later round.
      const securityFindings = liveInScope(out.security.findings).filter((f) =>
        isBlockingSeverity(f.severity),
      );
      const parts: string[] = [];
      if (peerFindings.length) {
        parts.push('### Peer review\n' + peerFindings.map(diagnosisLine).join('\n'));
      }
      if (securityFindings.length) {
        parts.push('### Security\n' + securityFindings.map(diagnosisLine).join('\n'));
      }
      for (const lens of out.extraLenses) {
        const lensFindings = live(lens.findings).filter(
          (f) => !findingUpstream(f) && isBlockingSeverity(f.severity),
        );
        if (!lensFindings.length) continue;
        parts.push(`### ${lens.title}\n` + lensFindings.map(diagnosisLine).join('\n'));
      }
      if (parts.length === 0) return null;
      // Last, so it reads as a caveat on the findings above rather than displacing them.
      if (out.recurringNote) parts.push(out.recurringNote);
      return {
        blocking: true,
        diagnosis: parts.join('\n\n'),
        guidance: out.recurringNote
          ? `${VALIDATE_THEN_ACT}\n\n${RECURRING_HEADER}`
          : VALIDATE_THEN_ACT,
      };
    },
  },

  async detect(ctx: StepContext): Promise<CodeReviewDetect> {
    const worktree = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01-worktree-setup');
    const wt = worktree?.output as { worktreePath?: string } | null;
    if (!wt?.worktreePath) {
      throw new Error('08c-code-review requires 01-worktree-setup to have produced a worktree');
    }

    // Index + pointer, not the whole document: each parallel reviewer embeds the spec in
    // its OWN prompt and prompt caching can't dedup across sessions, so the fan-out pays
    // for the spec once per agent. Gate 1 already wrote the full text to `.haive/spec.md`,
    // which the pointer names.
    const spec = (await resolveSpecView(ctx)).text;

    // DAG debt: documented compromises reviewers must not flag (07b pattern).
    let debtBlock = '';
    const dagPlan = await readReviewDagPlanMode(ctx.db, ctx.taskId);
    if (dagPlan?.mode === 'dag') {
      const issues = await ctx.db
        .select({
          issueKey: schema.taskDagIssues.issueKey,
          title: schema.taskDagIssues.title,
          debtItems: schema.taskDagIssues.debtItems,
        })
        .from(schema.taskDagIssues)
        .where(eq(schema.taskDagIssues.taskId, ctx.taskId));
      const lines = issues
        .filter((i) => ((i.debtItems ?? []) as unknown[]).length > 0)
        .map(
          (i) =>
            `- ${safeKey(i.issueKey)} (${safeTitle(i.title)}): ${JSON.stringify(i.debtItems).slice(0, 500)}`,
        );
      if (lines.length > 0) {
        // Rendered raw here and fenced by `fencedDebtBlock` where the prompt is assembled —
        // this field is persisted detect output, so a payload written before the fence
        // existed must pick it up on replay.
        debtBlock = [
          'KNOWN TECHNICAL DEBT (documented compromises): review these with LOWER severity — they',
          'are known and accepted. Only flag if they introduce security vulnerabilities or cascading',
          'failures.',
          ...lines,
        ].join('\n');
      }
    }

    const task = await readReviewQaLevel(ctx.db, ctx.taskId);
    const level = (task?.adversarialQaLevel ?? 'none') as QaLevel;
    const meta = await loadTaskMeta(ctx.db, ctx.taskId);

    return {
      taskBrief: briefFromTaskMeta(meta.title, meta.description),
      spec,
      dependencyPolicy: await loadDependencyPolicy(ctx, wt.worktreePath),
      worktreePath: wt.worktreePath,
      implementationFiles: await collectImplementationFiles(ctx, wt.worktreePath),
      debtBlock,
      level,
      promptDefectCapture: await isStepGuidanceEnabled(ctx.db, ctx.taskId),
      reviewDimensionIds: (await resolveTaskReviewDimensions(ctx.db, ctx.taskId)).enabled.map(
        (d) => d.id,
      ),
      refuteLensCount: await readTolerant(() =>
        configService.getNumber(CONFIG_KEYS.REVIEW_REFUTE_LENSES, REFUTE_LENSES.length),
      ),
      refuteEnabled: await readTolerant(() =>
        configService.getBoolean(CONFIG_KEYS.REVIEW_REFUTE_ENABLED, true),
      ),
    };
  },

  agentMining: {
    personaIds: (id) =>
      ['peer-reviewer', 'security-code-reviewer', ...REVIEW_LENSES.map((lens) => lens.id)].includes(
        id,
      )
        ? [id]
        : [],
    requiredCapabilities: ['tool_use'],
    // Source-level review by design: the personas read the change as written and never
    // run the app, so a browser and a container control plane are tool definitions they
    // pay for and cannot use.
    toolProfile: 'rag_only',
    timeoutMs: REVIEW_TIMEOUT_MS,
    // A reviewer SIGKILLed at 30 minutes loses every finding it made. Steer it to bank
    // the verified ones first. Safe here because a reviewer only reads and reports.
    //
    // Only reaches a STEERABLE provider (claude-code, muse, zai, ollama, openrouter). On codex,
    // gemini, amp or antigravity there is no wind-down at all and the kill is
    // zero-grace — so on those the escalating per-agent budget, not this, is what keeps
    // a long review from dying empty. exec-core logs when the request cannot be honored.
    softTimeout: true,
    async selectAgents({ ctx, detected }): Promise<AgentMiningDispatch[]> {
      // Mining has no bypass stub; under test bypass return [] so the smoke
      // doesn't enqueue real CLI jobs (mirrors 03-discovery's empty-persona path).
      if (process.env.HAIVE_TEST_BYPASS_LLM === '1') return [];
      const d = detected as CodeReviewDetect;
      // Guarded here rather than in detect() so the REPLAY path is covered too: step-runner
      // re-runs detect() only when detect_output is null, so a row stored before this shipped
      // reaches the prompt builders directly. Still before any dispatch, so nothing is spent.
      assertReviewableChange('08c-code-review', d.implementationFiles);
      await hydrateTaskBrief(ctx, d);
      const testNotice = [
        fixTestReviewNotice(await loadFixTestRecords(ctx.db, ctx.taskId, 30, { patches: false })),
        tamperReviewNotice(await loadTamperHistory(ctx.db, ctx.taskId)),
      ]
        .filter(Boolean)
        .join('\n\n');
      // roleKey === agentId here: every reviewer in this wave is a fixed persona, so its
      // id is already the stable seat STEP_MINING_SEATS enumerates.
      return [
        {
          agentId: 'peer-reviewer',
          personaIds: ['peer-reviewer'],
          agentTitle: 'Peer Reviewer',
          prompt: [buildPeerPrompt(d), testNotice].filter(Boolean).join('\n\n'),
          roleKey: 'peer-reviewer',
        },
        {
          agentId: 'security-code-reviewer',
          personaIds: ['security-code-reviewer'],
          agentTitle: 'Security Code Reviewer',
          prompt: [buildSecurityPrompt(d), testNotice].filter(Boolean).join('\n\n'),
          roleKey: 'security-code-reviewer',
        },
        ...lensesForLevel(d.level).map((lens) => ({
          agentId: lens.id,
          personaIds: [lens.id],
          agentTitle: lens.title,
          prompt: [buildLensPrompt(lens, d), testNotice].filter(Boolean).join('\n\n'),
          roleKey: lens.id,
        })),
      ];
    },
    // One re-roll per reviewer. parseJsonLoose already salvages a truncated or
    // malformed turn via a balanced-brace scan and a jsonrepair pass, so a reviewer
    // that still yields nothing usually emitted prose — a fresh roll fixes that far
    // more cheaply than a fix round or a developer reject. Two, not three: the
    // failure is rare, and the degrade path below is a safe floor.
    //
    // retryOnInvocationFailure re-rolls the OTHER way a reviewer produces nothing: a
    // terminal killed before it finished. That re-roll happens at the barrier, before
    // apply() sees the batch, and a budget kill comes back on the next rung of the
    // per-agent ladder — re-running a 30-minute timeout at 30 minutes just buys the
    // same kill twice.
    retry: { maxAttempts: 2, retryOnInvocationFailure: shouldRetryMiningTerminalFailure },
  },

  async apply(ctx, args): Promise<CodeReviewApply> {
    const results = args.agentMiningResults ?? [];
    const peerOutcome = miningOutcome(results, 'peer-reviewer');
    const securityOutcome = miningOutcome(results, 'security-code-reviewer');
    const peerRaw = peerOutcome.kind === 'done' ? peerOutcome.raw : null;
    const securityRaw = securityOutcome.kind === 'done' ? securityOutcome.raw : null;
    const peer = parsePeerReview(peerRaw, args.isFinalMiningAttempt);
    const security = parseSecurityReview(securityRaw, args.isFinalMiningAttempt);
    const enabled = resolveReviewDimensions(args.detected.reviewDimensionIds).enabled;
    // Canonical ids on output; match either id or label without case, and ignore
    // disabled/unknown dimensions. The prompt and coverage use this same selection.
    const checks = (peer?.checks ?? []).flatMap((check) => {
      const name = check.dimension.trim().toLowerCase();
      const dimension = enabled.find(
        (d) => d.id.toLowerCase() === name || d.label.toLowerCase() === name,
      );
      return dimension ? [{ ...check, dimension: dimension.id }] : [];
    });
    const covered = new Set(checks.map((check) => check.dimension));
    const checksIssue = peer
      ? incompleteDimensionIssue(enabled.filter((d) => !covered.has(d.id)))
      : null;

    if (peerOutcome.kind === 'absent' && securityOutcome.kind === 'absent') {
      // No reviewer was ever DISPATCHED (test bypass, or selectAgents returned nothing).
      // Nothing was asked for, so nothing is missing and there is nothing to block on.
      //
      // Deliberately keyed on 'absent', not on empty output: two reviewers that were
      // dispatched and then killed at their budget also produce no output, and taking this
      // exit for them reported `reviewed: false` — which gate 2 reads as "no review step
      // ran" and skips its row entirely. That is how a task with THREE dead reviewers
      // showed a clean bill of health. Those fall through to the degrade path below.
      ctx.logger.info('code review dispatched no agents (bypass or no-op)');
      return {
        reviewed: false,
        peer: { verdict: 'APPROVE', findings: [], positives: [], checks: [] },
        security: { verdict: 'SECURE', findings: [] },
        extraLenses: [],
        blocking: false,
        reviewIncomplete: false,
        advisoryVerdict: false,
        coverage: fileCoverage(args.detected.implementationFiles),
        refutedCount: 0,
        counts: { peer: 0, securityCriticalHigh: 0 },
        // Nothing was reviewed, so nothing can have recurred.
        recurringNote: '',
      };
    }

    // A reviewer that produced no usable verdict must NOT be reported as APPROVE/SECURE —
    // that would advance unreviewed code. Two ways to get here and they are treated
    // identically: KILLED before finishing (budget, orphan, preemption, no provider), or RAN
    // and emitted something the jsonrepair salvage still could not read. While the agent has
    // a re-roll left, throw so the runner re-dispatches just that reviewer; once its budget
    // is spent, degrade to a visible, non-approving finding and flag the review incomplete.
    const peerIssue =
      peerOutcome.kind === 'absent' || peer != null
        ? null
        : incompleteReviewIssue('Peer review', peerOutcome);
    const securityIssue =
      securityOutcome.kind === 'absent' || security != null
        ? null
        : incompleteReviewIssue('Security review', securityOutcome);
    if (peerIssue || checksIssue || securityIssue) {
      ctx.logger.warn(
        { peer: peerIssue ?? checksIssue, security: securityIssue },
        'code review incomplete — surfacing as non-approving, not silently approving',
      );
    }

    // The synthetic "did not complete" findings stay below the blocking tier on
    // purpose: a reviewer that failed to emit JSON is not evidence the CODE is
    // wrong, so it must not route the change back to the implementer. It is
    // non-approving, and the developer decides at gate 2.
    const peerOut: CodeReviewOutput['peer'] = peer
      ? {
          verdict: checksIssue && peer.verdict === 'APPROVE' ? 'DISCUSS' : peer.verdict,
          findings: [
            ...peer.findings,
            ...(checksIssue ? [{ severity: 'medium' as const, issue: checksIssue }] : []),
          ],
          positives: peer.positives,
          checks,
        }
      : {
          verdict: peerIssue ? 'DISCUSS' : 'APPROVE',
          findings: peerIssue ? [{ severity: 'medium', issue: peerIssue }] : [],
          positives: [],
          checks: [],
        };
    const securityOut: { verdict: string; findings: SecurityFinding[] } = security
      ? { verdict: security.verdict, findings: security.findings }
      : {
          verdict: securityIssue ? 'NEEDS_FIXES' : 'SECURE',
          findings: securityIssue ? [{ severity: 'medium', issue: securityIssue }] : [],
        };

    // Extra review lenses — present only when the task
    // level enabled them. Mirror the peer/security de-silence rule exactly: a lens that
    // was DISPATCHED and produced no usable verdict surfaces as non-approving, never
    // silent. Only a lens this level never selected is skipped.
    const extraLenses: ReviewLensResult[] = [];
    // Re-rolling a partial report would replace the findings we recovered from it.
    const partialReviewers: string[] = [];
    function markPartial(id: string, findings: PeerFinding[] | SecurityFinding[]) {
      partialReviewers.push(id);
      findings.push({
        severity: 'medium',
        issue: `Reviewer "${id}" returned a partial report. Some findings may be missing.`,
      });
    }
    if (peer?.incomplete) markPartial('peer-reviewer', peerOut.findings);
    if (security?.incomplete) markPartial('security-code-reviewer', securityOut.findings);
    const unparsedLensIds: string[] = [];
    for (const lens of REVIEW_LENSES) {
      const outcome = miningOutcome(results, lens.id);
      if (outcome.kind === 'absent') continue;
      const parsed =
        outcome.kind === 'done' ? parseReviewLens(outcome.raw, args.isFinalMiningAttempt) : null;
      if (parsed == null) {
        const issue = incompleteReviewIssue(lens.title, outcome);
        unparsedLensIds.push(lens.id);
        ctx.logger.warn(
          { lens: lens.id, issue },
          'review lens incomplete — surfacing as non-approving, not silently approving',
        );
        extraLenses.push({
          id: lens.id,
          title: lens.title,
          verdict: 'DISCUSS',
          findings: [{ severity: 'medium', issue }],
        });
        continue;
      }
      if (parsed.incomplete) markPartial(lens.id, parsed.findings);
      extraLenses.push({
        id: lens.id,
        title: lens.title,
        verdict: parsed.verdict,
        findings: parsed.findings,
      });
    }

    // Re-roll the reviewers whose output could not be read, while any of them still
    // has budget. The runner re-dispatches only these; the other agents' completed
    // rows are untouched, and apply() runs again once they finish.
    const unreadable = [
      ...(peerIssue ? ['peer-reviewer'] : []),
      ...(securityIssue ? ['security-code-reviewer'] : []),
      ...unparsedLensIds,
    ];
    // A reviewer that DIED is re-rolled only when its failure was transient — the same veto
    // retryOnInvocationFailure applies at the barrier. Re-rolling every unreadable reviewer
    // bypassed it: three reviewers killed by one 429 were asked again from here and burned a
    // second wave of doomed calls. `unreadable` stays UNFILTERED below, because an agent that
    // cannot be re-rolled still leaves the review incomplete.
    const rerollable = unreadable.filter((id) => shouldRerollMiningAgent(results, id));
    if (rerollable.length > 0 && args.isFinalMiningAttempt === false) {
      throw new MiningRetryError(rerollable);
    }

    // Budget spent (or no retry configured): the review did not complete. This is NOT
    // blocking — the reviewer failed, not the code, and routing the change back to the
    // implementer for that would burn a fix round on nothing. It must still not read as
    // OK at gate 2, which is what reviewIncomplete carries.
    // A readable reply with missing rows is incomplete, but never re-dispatched.
    if (partialReviewers.length) {
      ctx.logger.warn({ partialReviewers }, 'reviewers returned partial reports');
    }
    const reviewIncomplete =
      unreadable.length > 0 || checksIssue !== null || partialReviewers.length > 0;

    // A violation of a rule the peer reviewer was given blocks, whatever severity it gave it.
    const peerInvocationId = miningInvocationId(results, 'peer-reviewer');
    const given = await givenRuleIds(ctx, peerOut.findings, peerInvocationId);
    const ruled = raiseRuleViolations(peerOut.findings, given);
    peerOut.findings = ruled.items;

    // Block on what we REPORT, not on what parsed: peerOut/securityOut carry the
    // synthetic findings for an unparseable reviewer, so the blocking decision and
    // the gate-2 finding list can never disagree.
    const d = args.detected as CodeReviewDetect;
    const findings = [
      ...peerOut.findings,
      ...securityOut.findings,
      ...extraLenses.flatMap((lens) => lens.findings),
    ];
    const policy =
      findings.length > 0 ? await loadReviewDependencyPolicy(ctx, d) : d.dependencyPolicy;
    for (const finding of findings) {
      finding.upstream = upstreamKind(finding.path, policy);
    }
    let blocking = computeBlocking(peerOut, securityOut, extraLenses);

    // Refutation, in two passes over the same apply(). The first throws to dispatch one
    // refuter per blocking finding (apply cannot fan out itself — see MiningWaveError);
    // the second reads their verdicts back and recomputes what still blocks.
    //
    // Only blocking findings are refuted, and collectRefutable enforces that: they are
    // the only ones that cost a fix round. An empty list therefore means nothing blocks
    // and there is no claim to disprove.
    const waveRan = results.some((r) => r.agentId.startsWith(REFUTER_PREFIX));
    let refutedCount = 0;
    // How many angles each finding is attacked from. Both passes use the value detect()
    // resolved, so the ids cannot disagree. A detect stored before it was carried falls back
    // to the live read, lazily inside the refutation branches, so a review with nothing
    // blocking touches the config service no more than it did before.
    if (waveRan) {
      const refuteLenses = refuteLensesFor(
        d.refuteLensCount ??
          (await configService.getNumber(CONFIG_KEYS.REVIEW_REFUTE_LENSES, REFUTE_LENSES.length)),
      );
      refutedCount = applyRefutations(
        results,
        peerOut,
        securityOut,
        extraLenses,
        refuteLenses,
        given,
      );
      blocking = computeBlocking(
        { findings: live(peerOut.findings) },
        { findings: live(securityOut.findings) },
        extraLenses.map((l) => ({ findings: live(l.findings) })),
      );
    } else if (args.miningWaveExhausted !== true) {
      const refutable = collectRefutable(peerOut, securityOut, extraLenses, given);
      if (
        refutable.length > 0 &&
        (d.refuteEnabled ??
          (await configService.getBoolean(CONFIG_KEYS.REVIEW_REFUTE_ENABLED, true)))
      ) {
        const refuteLenses = refuteLensesFor(
          d.refuteLensCount ??
            (await configService.getNumber(CONFIG_KEYS.REVIEW_REFUTE_LENSES, REFUTE_LENSES.length)),
        );
        // Worst first (severityRank: lower is more severe), so a capped wave spends its
        // invocations on the findings that hurt most if they are wrong.
        const wave = [...refutable]
          .sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
          .slice(0, MAX_REFUTERS);
        if (wave.length < refutable.length) {
          ctx.logger.warn(
            { total: refutable.length, refuting: wave.length },
            'more blocking findings than refuters; the overflow stands unrefuted',
          );
        }
        ctx.logger.info(
          { count: wave.length, lenses: refuteLenses.length },
          'dispatching refuters for blocking findings',
        );
        // A second-wave dispatch may resume detect output from before taskBrief existed.
        await hydrateTaskBrief(ctx, d);
        const testNotice = [
          fixTestReviewNotice(await loadFixTestRecords(ctx.db, ctx.taskId, 30, { patches: false })),
          tamperReviewNotice(await loadTamperHistory(ctx.db, ctx.taskId)),
        ]
          .filter(Boolean)
          .join('\n\n');
        throw new MiningWaveError(
          // The agent id here is per FINDING and unbounded, so it cannot be a seat. The
          // LENS is what repeats across the wave and is what a per-seat model choice is
          // about, so that is the roleKey — namespaced so a lens id can never collide
          // with a wave-1 reviewer id. A null lens (fewer lenses than the full panel) is the
          // one generic 'refuter' seat.
          wave.flatMap((f, i) =>
            refuteLenses.map((lens) => ({
              agentId: lensAgentId(f.agentId, lens),
              agentTitle: refuterTitle(f, i, wave.length, lens),
              prompt: [buildRefutePrompt(args.detected, f, lens), testNotice]
                .filter(Boolean)
                .join('\n\n'),
              roleKey: lens ? `refuter:${lens.id}` : 'refuter',
            })),
          ),
        );
      }
    }

    await recordReviewFindings(ctx, '08c-code-review', [
      ...peerOut.findings.map((f) => ({
        reviewerId: 'peer-reviewer',
        cliInvocationId: miningInvocationId(results, 'peer-reviewer'),
        severity: f.severity,
        issue: f.issue,
        path: f.path,
        lines: f.lines,
        fix: f.fix,
        blocking: isBlockingSeverity(f.severity) && !f.refuted && !findingUpstream(f),
        disposition: f.refuted ? ('dismissed_refuted' as const) : ('open' as const),
        dispositionSource: f.refuted ? 'refuter' : undefined,
        raw: f,
      })),
      ...securityOut.findings.map((f) => ({
        reviewerId: 'security-code-reviewer',
        cliInvocationId: miningInvocationId(results, 'security-code-reviewer'),
        severity: f.severity,
        issue: f.issue,
        path: f.path,
        lines: f.line,
        fix: f.fix,
        // Written, not dropped — the whole point of keeping the field rather than deleting
        // it. The row stays queryable as the advisory it is, with `blocking: false`.
        blocking:
          isBlockingSeverity(f.severity) && !f.refuted && !isOutOfScope(f) && !findingUpstream(f),
        disposition: f.refuted ? ('dismissed_refuted' as const) : ('open' as const),
        dispositionSource: f.refuted ? 'refuter' : undefined,
        raw: f,
      })),
      ...extraLenses.flatMap((lens) =>
        lens.findings.map((f) => ({
          reviewerId: lens.id,
          cliInvocationId: miningInvocationId(results, lens.id),
          severity: f.severity,
          issue: f.issue,
          path: f.path,
          lines: f.lines,
          fix: f.fix,
          blocking: isBlockingSeverity(f.severity) && !f.refuted && !findingUpstream(f),
          disposition: f.refuted ? ('dismissed_refuted' as const) : ('open' as const),
          dispositionSource: f.refuted ? 'refuter' : undefined,
          raw: f,
        })),
      ),
    ]);

    const securityCriticalHigh = liveInScope(securityOut.findings).filter((f) =>
      isBlockingSeverity(f.severity),
    ).length;
    // Logged beside it so the fence can be MEASURED rather than assumed: a run where this
    // is large and `blocking` is false is the fence working, not a review that found nothing.
    const securityOutOfScope = securityOut.findings.filter(isOutOfScope).length;
    // After applyRefutations, so a verdict its refuted findings no longer support has
    // already been downgraded and does not hold the gate.
    const upstreamObservations = [
      ...peerOut.findings,
      ...securityOut.findings,
      ...extraLenses.flatMap((lens) => lens.findings),
    ].some((f) => !f.refuted && findingUpstream(f));
    const advisoryVerdict =
      upstreamObservations || (!blocking && hasNonApprovingVerdict(peerOut, securityOut));

    ctx.logger.info(
      {
        peerVerdict: peerOut.verdict,
        securityVerdict: securityOut.verdict,
        peerFindings: peerOut.findings.length,
        raisedByRule: ruled.raised,
        stampedRules: ruled.stamped,
        securityCriticalHigh,
        securityOutOfScope,
        lenses: extraLenses.map((l) => `${l.id}:${l.verdict}`),
        blocking,
        advisoryVerdict,
        refutedCount,
        reviewIncomplete,
        unreadable,
      },
      'code review complete',
    );

    // Built here, not in fixLoop.evaluate: that hook is synchronous and gets only the
    // output. Scoped to the findings that would actually be sent back — a refuted or
    // fenced-out finding costs no fix round, so its history is not the fixer's problem.
    const recurrence = await loadFindingRecurrence(ctx, ctx.round);
    const recurringNote = buildRecurringNote(
      [
        ...live(peerOut.findings)
          .filter((f) => !findingUpstream(f) && isBlockingSeverity(f.severity))
          .map((f) => ({ reviewerId: 'peer-reviewer', path: f.path })),
        ...liveInScope(securityOut.findings)
          .filter((f) => isBlockingSeverity(f.severity))
          .map((f) => ({
            reviewerId: 'security-code-reviewer',
            path: f.path,
          })),
        ...extraLenses.flatMap((lens) =>
          live(lens.findings)
            .filter((f) => !findingUpstream(f) && isBlockingSeverity(f.severity))
            .map((f) => ({ reviewerId: lens.id, path: f.path })),
        ),
      ],
      recurrence,
    );

    // Independent of the observation store: this remains the House rules gate input.
    const attempted = peer !== null && Boolean(peerInvocationId);
    const fingerprint = attempted ? await taskChangeFingerprint(ctx) : null;
    const unread = attempted && fingerprint === null && (await hasTaskWorktree(ctx));
    return {
      reviewed: true,
      peer: peerOut,
      security: securityOut,
      extraLenses,
      blocking,
      reviewIncomplete,
      ...(partialReviewers.length ? { partialReviewers } : {}),
      advisoryVerdict,
      coverage: fileCoverage(args.detected.implementationFiles),
      refutedCount,
      counts: { peer: peerOut.findings.length, securityCriticalHigh },
      recurringNote,
      ...(peer === null ? {} : { ruleConflicts: peer.ruleConflicts, peerInvocationId }),
      ...(fingerprint === null ? {} : { changeFingerprint: fingerprint }),
      ...(unread ? { changeFingerprintUnread: true as const } : {}),
    };
  },
};
stampVerificationStep(codeReviewStep, 'review');
