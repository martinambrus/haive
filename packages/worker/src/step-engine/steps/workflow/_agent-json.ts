import { z } from 'zod';
import { parseJsonLooseValidated, type AgentReportOptions } from '../_fenced-json.js';

/**
 * Does this candidate name at least one of the keys that identify the agent's OWN
 * output?
 *
 * Every step's schema defaults or optionalises nearly every field — an agent may
 * legitimately emit `{"verdict":"APPROVE"}` and nothing else — so an unguarded safeParse
 * validates ANY object as an empty, successful result. That is what lets a JSON value the
 * agent merely QUOTED stand in for the answer it never gave.
 *
 * Pass the keys the agent cannot omit and still have said anything.
 */
export function hasAnyKey(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return keys.some((key) => key in value);
}

/**
 * Select an agent's last matching report, or null when the output is unreadable.
 *
 * Agents fence JSON they did not author: a reviewer quotes `composer.json` as evidence,
 * an adversary fences its JSON exploit payload as proof, a validator shows the config it
 * checked. Anchoring on the first fence — what parseJsonLoose does — takes that quoted
 * value and never sees the answer. parseJsonLooseValidated scans complete objects and
 * takes the LAST one `accept` approves, because the agent prompts all say "when finished
 * emit ONE JSON object": the answer is what it finishes with.
 *
 * Use `accept` to identify the report by its keys (see hasAnyKey). Validate the schema
 * after selection. Returning null for a malformed final report inside `accept` would
 * leave an earlier clean draft in its place.
 *
 * The second argument tells the guard whether the parser repaired this candidate.
 * A repaired list can preserve real edits even when an empty one proves nothing.
 *
 * `raw` is the step's `output ?? rawOutput`: an already-parsed object when the CLI's
 * whole result text was strict JSON, otherwise the raw text.
 */
export function parseAgentJson<T>(
  raw: unknown,
  accept: (candidate: unknown, repaired: boolean, cut?: boolean) => T | null,
  options?: AgentReportOptions,
): T | null {
  if (!raw) return null;
  if (typeof raw === 'object') return accept(raw, false);
  if (typeof raw !== 'string') return null;
  return parseJsonLooseValidated(raw, accept, options);
}

// Native replay and other structured-output readers share parseAgentJson.
// Readers that can safely reject an ambiguous draft opt in here.
export function parseAgentReport<T>(
  raw: unknown,
  accept: (candidate: unknown, repaired: boolean, cut?: boolean) => T | null,
) {
  return parseAgentJson(raw, accept, { agentReport: true });
}

/** Select the last report by its identifying keys, even when it fails validation. */
export function selectAgentReport(
  raw: unknown,
  keys: readonly string[],
  options?: { keepDraftOnCut: boolean },
) {
  const parse = options?.keepDraftOnCut ? parseAgentJson : parseAgentReport;
  return parse(raw, (candidate) => (hasAnyKey(candidate, keys) ? candidate : null));
}

/** Keep partial evidence separate so a repaired pass cannot authorize a check. */
export function selectCheckReport(raw: unknown, keys: readonly string[]) {
  return parseAgentReport(raw, (candidate, _, cut = false) =>
    hasAnyKey(candidate, keys) ? { candidate, cut } : null,
  );
}

/**
 * A cut report can prove individual problems even when the last entry
 * is unfinished. The caller must keep the report failing or incomplete.
 */
export function cutList<T>(item: z.ZodType<T>) {
  return z.array(z.unknown()).transform((entries) =>
    entries.flatMap((entry) => {
      const parsed = item.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  );
}

export function cutFindings<T>(item: z.ZodType<T>) {
  return cutList(item).refine((findings) => findings.length > 0);
}

/**
 * A textless finding cannot justify a fix, but its siblings still can. Keep
 * other schema errors strict and leave a wholly unusable list on the existing
 * unreadable path so it cannot turn into a clean empty list.
 */
export function filterFindingText(
  candidate: Record<string, unknown>,
  field: 'issues' | 'findings',
  textKeys: readonly string[],
) {
  const entries = candidate[field];
  if (!Array.isArray(entries)) return { candidate, incomplete: false };
  const kept = entries.filter((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
    return textKeys.some((key) => typeof entry[key] === 'string' && entry[key].trim());
  });
  if (kept.length === entries.length) return { candidate, incomplete: false };
  if (!kept.length) return null;
  return { candidate: { ...candidate, [field]: kept }, incomplete: true };
}

/** A review names a verdict or a findings list. Anything else is not one. */
const REVIEW_KEYS = ['verdict', 'findings'] as const;

/** True when the candidate is plausibly a reviewer's own report rather than some other
 *  JSON it printed. */
export function hasReviewShape(value: unknown): value is Record<string, unknown> {
  return hasAnyKey(value, REVIEW_KEYS);
}

/** Select by shape before validating so an unusable final report supersedes a clean draft. */
export function selectReviewReport(raw: unknown) {
  return parseAgentReport(raw, (candidate, _, cut = false) =>
    hasReviewShape(candidate) ? { candidate, cut } : null,
  );
}

/**
 * parseAgentJson with the reviewer shape gate applied. Null is the caller's signal to
 * re-roll that agent (agentMining.retry) and, once its budget is spent, to degrade to a
 * visible non-approving finding — never to a silent APPROVE.
 */
export function parseReviewJson<T>(
  raw: unknown,
  accept: (candidate: Record<string, unknown>, cut: boolean, incomplete: boolean) => T | null,
  isFinalAttempt = true,
  textKeys: readonly string[] = ['issue', 'description', 'title'],
): T | null {
  const report = selectReviewReport(raw);
  if (!report) return null;
  const { candidate, cut } = report;
  const filtered = filterFindingText(candidate, 'findings', textKeys);
  // A dropped entry may have been the only blocker. Give the reviewer
  // its remaining attempt before settling for the readable findings.
  if (!filtered || (filtered.incomplete && !isFinalAttempt)) return null;
  // A cut reply can establish a finding, never its absence. Each reviewer
  // checks entries against its own schema before accepting the report.
  if (cut && (!Array.isArray(candidate.findings) || !candidate.findings.length)) return null;
  return accept(filtered.candidate, cut, cut || filtered.incomplete);
}
