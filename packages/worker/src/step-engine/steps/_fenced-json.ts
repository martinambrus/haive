/**
 * Robust extraction of JSON emitted by CLI agents inside ```json fenced blocks.
 *
 * Agents wrap their JSON in a ```json fence, but a string field in that JSON can
 * carry free-form markdown or code (a spec body, a KB article, a skill body) which
 * itself contains nested ``` code fences. A non-greedy /```json([\s\S]*?)```/ stops
 * at the FIRST inner fence and truncates the JSON, so JSON.parse throws. These
 * helpers brace-match instead: they anchor on the fence then balance-scan the
 * brackets with string/escape awareness, so nested fences and any trailing prose
 * after the value are ignored. They also recover fence-less raw JSON.
 *
 * The string-returning helpers (extractFencedJson / extractFencedJsonObjects) hand
 * back STRINGS; callers run JSON.parse and their own shape guards. parseJsonLoose
 * goes one step further and returns the parsed value, with a jsonrepair salvage pass.
 */

import { scanFences } from '@haive/shared/markdown-fences';
import { jsonrepair } from 'jsonrepair';

/**
 * Index of the bracket that closes the `{` or `[` at `openIdx`, or -1 if the value
 * never closes. String- and escape-aware so brackets inside string values are
 * ignored. Tracks only the open char's bracket type; the other bracket type is
 * always balanced within a valid JSON value, so it can be skipped.
 */
export function findBalancedEnd(text: string, openIdx: number): number {
  const open = text[openIdx];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extract a single top-level JSON value (object OR array) from agent text. Anchors
 * on the first ```json fence (falls back to offset 0 when there is no fence), finds
 * the first `{` or `[`, and balance-matches to its partner. Returns the JSON slice,
 * or null when no balanced value is found. Immune to nested ``` fences inside string
 * values and to trailing prose after the value.
 */
export function extractFencedJson(text: string): string | null {
  const fence = /```json\s*/i.exec(text);
  const start = fence ? fence.index + fence[0].length : 0;
  let open = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') {
      open = i;
      break;
    }
  }
  if (open < 0) return null;
  const end = findBalancedEnd(text, open);
  if (end < 0) return null;
  return text.slice(open, end + 1);
}

/**
 * Extract every top-level balanced `{...}` object from agent text. Use for payloads
 * that emit several separate objects (multiple ```json blocks) or a top-level array
 * of objects that should be salvaged element by element. Each candidate starts at a
 * `{` followed by a quoted key. Returns the object slices in order.
 */
export function extractFencedJsonObjects(text: string): string[] {
  return Array.from(scanJsonObjects(text), ({ start, end }) => text.slice(start, end + 1));
}

/** Exclude Markdown examples from both object selection and the loose fallback.
 * Keep offsets intact so the scanner can still balance and read the original JSON. */
function candidateText(text: string): string {
  if (!text.includes('`') && !text.includes('~~~')) return text;
  const lines = text.split('\n');
  let offset = 0;
  const starts = lines.map((line) => {
    const start = offset;
    offset += line.length + 1;
    return start;
  });
  const parts: string[] = [];
  let kept = 0;
  const exclude = (start: number, end: number) => {
    // Code without an opening bracket cannot supply a candidate. Leave it
    // intact because it can be part of a string in a repairable reply.
    if (!/[{\[]/.test(text.slice(start, end))) return;
    parts.push(text.slice(kept, start), ' '.repeat(end - start));
    kept = end;
  };

  function prose(start: number, end: number) {
    // Pair equal-length backtick runs within a paragraph. Index the next match
    // once so unmatched runs do not repeatedly search the rest of the reply.
    const body = text.slice(start, end);
    if (!body.includes('`')) return;
    const runs = new Map<number, number>();
    const closes = new Map<number, number>();
    for (const match of body.matchAll(/`+|\n[ \t\r]*\n/g)) {
      if (match[0][0] === '\n') {
        runs.clear();
        continue;
      }
      const size = match[0].length;
      const previous = runs.get(size);
      if (previous !== undefined) closes.set(previous, match.index + size);
      runs.set(size, match.index);
    }
    const tokens = /\{\s*"|`+/g;
    for (let match; (match = tokens.exec(body));) {
      if (match[0][0] === '{') {
        // Backticks inside a bare JSON string belong to the value. In particular,
        // a stray backtick there must not pair with the start of the next example.
        const close = findBalancedEnd(body, match.index);
        if (close < 0) break;
        tokens.lastIndex = close + 1;
        continue;
      }
      let slash = match.index;
      while (body[slash - 1] === '\\') slash--;
      if ((match.index - slash) % 2) continue;
      const close = closes.get(match.index);
      if (close === undefined) continue;
      exclude(start + match.index, start + close);
      tokens.lastIndex = close;
    }
  }

  let start = 0;
  for (const fence of scanFences(lines)) {
    const open = starts[fence.open]!;
    prose(start, open);
    start = fence.close === null ? text.length : (starts[fence.close + 1] ?? text.length);
    if (fence.lang.toLowerCase() !== 'json') exclude(open, start);
  }
  prose(start, text.length);
  return kept ? parts.join('') + text.slice(kept) : text;
}

function* scanJsonObjects(
  text: string,
  candidates = candidateText(text),
  includeUnbalanced = false,
) {
  const candidateRe = /\{\s*"/g;
  let cursor = 0;
  while (cursor < text.length) {
    candidateRe.lastIndex = cursor;
    const m = candidateRe.exec(text);
    if (!m) break;
    if (candidates[m.index] !== '{') {
      cursor = candidateRe.lastIndex;
      continue;
    }
    const end = findBalancedEnd(text, m.index);
    if (end < 0 && !includeUnbalanced) break;
    yield { start: m.index, end };
    // An unfinished example in narration can precede the actual report.
    cursor = end < 0 ? m.index + 1 : end + 1;
  }
}

/**
 * Raw slice from the first `{` or `[` (after a ```json fence when present, else from
 * offset 0) to end-of-text, with no closing-bracket requirement. This is the only
 * candidate that survives a TRUNCATED stream — output cut mid-value, so there is no
 * balanced close and no closing ``` fence — which jsonrepair can then complete.
 * Returns null when the text holds no bracket at all (pure prose).
 */
function rawJsonTail(text: string): string | null {
  const fence = /```json\s*/i.exec(text);
  const start = fence ? fence.index + fence[0].length : 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') return text.slice(i);
  }
  return null;
}

/**
 * Escape double-quotes that sit INSIDE a JSON string but were left unescaped by a
 * weak model — e.g. a literal `"` in a value (`` and `"` to `&quot;` ``). Such a
 * stray quote desyncs both the balanced scanner (findBalancedEnd) and jsonrepair,
 * which each read it as a string boundary, so the whole value fails to parse.
 *
 * A `"` is a real string boundary only when the next non-space char is structural
 * (`:` `,` `}` `]`) or end-of-input; any other `"` inside an open string is an inner
 * quote and gets `\`-escaped. Already-escaped quotes (`\"`) are skipped, so VALID
 * JSON passes through byte-for-byte unchanged (no false escapes). Best-effort: an
 * inner quote that happens to be followed by a structural char (the genuinely
 * ambiguous `he said "ok", bye` shape) is still mis-read — callers validate the
 * parsed shape downstream, so a wrong recovery is rejected, not trusted.
 *
 * Run this on the raw tail (which starts at the first bracket) so quote tracking
 * begins in sync — running it across leading prose would start mid-stream.
 */
export function escapeInnerQuotes(s: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inString) {
      out += c;
      if (c === '"') inString = true;
      continue;
    }
    if (c === '\\') {
      out += c + (s[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r')) {
        j++;
      }
      const next = s[j];
      if (next === undefined || next === ':' || next === ',' || next === '}' || next === ']') {
        out += c;
        inString = false;
      } else {
        out += '\\"';
      }
      continue;
    }
    out += c;
  }
  return out;
}

interface JsonCandidate {
  value: unknown;
  repaired: boolean;
  /** Only the loose fallback needs the original slice to distinguish a cut from a balanced repair. */
  repairedFrom?: string;
}

/** Strict parse of one candidate slice, then a jsonrepair salvage. Null when neither
 *  yields JSON. A slice always starts at a bracket, so a JSON `null` cannot collide
 *  with the failure value. */
function parseCandidate(slice: string): JsonCandidate | null {
  try {
    return { value: JSON.parse(slice), repaired: false };
  } catch {
    // fall through to the repair attempt
  }
  try {
    return { value: JSON.parse(jsonrepair(slice)), repaired: true };
  } catch {
    return null;
  }
}

/** Unbalanced objects after an accepted report that an agent report reader checks. */
export const MAX_UNBALANCED_CHECKS = 8;
/** Longest tail from an unbalanced object that an agent report reader repairs. */
export const MAX_UNBALANCED_TAIL = 64 * 1024;

/** Opt-in agent report selection; the limits default to the constants above. */
export interface AgentReportOptions {
  agentReport: boolean;
  maxUnbalancedChecks?: number;
  maxUnbalancedTail?: number;
}

/**
 * Parse the LAST JSON object in `text` that the CALLER accepts — not merely the first
 * one that is syntactically JSON.
 *
 * parseJsonLoose anchors on the first ```json fence (or the first bracket) and never
 * looks further. That is wrong whenever an agent emits JSON *before* its own answer: a
 * reviewer quoting `composer.json` as evidence, an adversary fencing its JSON payload as
 * proof. The decoy parses, the caller's schema is permissive enough to validate it, and
 * the agent's real output is never seen. Scanning every balanced `{"..."` object and
 * letting the caller's shape guard choose fixes that, and skips a brace that is merely
 * prose (`src/{a,b}.ts`), which is not a candidate at all.
 *
 * LAST, not first, because the agent prompts all say "when finished emit ONE JSON
 * object": the answer is what it finishes with, and anything JSON-shaped before it is
 * working material. Taking the first accepted candidate instead would let an inline
 * `{"verdict": "APPROVE"}` written in narration outrank the real REQUEST_CHANGES that
 * followed it — the same silent approval, entered through a different door. The scan
 * stops at the first unbalanced candidate. Agent reports can reject an ambiguous
 * draft there, but always use the same fallback when no draft was accepted.
 *
 * `accept` returns the parsed value on a match and null to reject. Falls back to
 * parseJsonLoose's deeper salvage — truncated tails, single quotes, unescaped inner
 * quotes — when no scanned candidate is accepted and recovery cannot select a quoted example.
 */
export function parseJsonLooseValidated<T>(
  text: string,
  accept: (candidate: unknown, repaired: boolean, cut?: boolean) => T | null,
  options?: AgentReportOptions,
): T | null {
  const read = (start: number, end: number) => {
    const candidate = parseCandidate(text.slice(start, end + 1));
    return candidate === null || candidate.value === null
      ? null
      : accept(candidate.value, candidate.repaired);
  };
  // An unbalanced object counts as a report when it cannot be repaired, when its
  // repair glues it to the values after it (an array, since it starts with `{`), or
  // when its repair passes the guard. Each check repairs the whole remaining tail,
  // and one repair can grow faster than the tail, so past MAX_UNBALANCED_CHECKS
  // checks, or a tail over MAX_UNBALANCED_TAIL characters, the reply is unreadable.
  const maxChecks = options?.maxUnbalancedChecks ?? MAX_UNBALANCED_CHECKS;
  const maxTail = options?.maxUnbalancedTail ?? MAX_UNBALANCED_TAIL;
  let checks = 0;
  const readsAsReport = (start: number) => {
    if (++checks > maxChecks || text.length - start > maxTail) {
      return true;
    }
    // Escaping quotes can anchor recovery on a later config fence and leave a clean
    // draft standing. Only a direct repair of this tail can rule out a report.
    const recovered = parseCandidate(text.slice(start));
    return !recovered || Array.isArray(recovered.value) || accept(recovered.value, true) !== null;
  };
  let last: T | null = null;
  const candidates = candidateText(text);
  const objects = scanJsonObjects(text, candidates, options?.agentReport);
  for (const { start, end } of objects) {
    if (end < 0) {
      if (last === null) break;
      // A repair can lose findings, and a later object could be nested in a cut
      // report or follow unfinished narration. Neither can safely replace the draft.
      if (readsAsReport(start)) return null;
      for (const later of objects) {
        const accepted =
          later.end < 0 ? readsAsReport(later.start) : read(later.start, later.end) !== null;
        if (accepted) return null;
      }
      return last;
    }
    const accepted = read(start, end);
    if (accepted !== null) last = accepted;
  }
  if (last !== null) return last;
  // The loose parser can also anchor on a quoted opener. Without its fence
  // delimiter it has just one possible start, so check that offset and keep
  // code inside repaired strings verbatim. With competing fence anchors only
  // salvage an unchanged tail, since repair can pick a different slice.
  let fallback = text;
  if (text !== candidates) {
    const tail = rawJsonTail(text);
    if (!tail || candidates[text.length - tail.length] === ' ') return null;
    if (text.includes('```')) {
      if (tail !== rawJsonTail(candidates)) return null;
      fallback = candidates;
    }
  }
  const loose = parseLooseCandidate(fallback);
  if (loose === null || loose.value === null) return null;
  // Only report readers ask whether repair supplied the closing bracket. Check the
  // winning slice, since an earlier example can have different balance.
  if (options?.agentReport && loose.repairedFrom) {
    const slice = loose.repairedFrom;
    const open = slice.search(/[{\[]/);
    // Escaping a real closing quote can hide a nested opener and make the child's
    // close look like the root's. Only the raw slice can establish completeness.
    if (open < 0 || findBalancedEnd(slice, open) < 0) {
      return accept(loose.value, true, true);
    }
  }
  return accept(loose.value, loose.repaired);
}

/**
 * Robust best-effort parse of a single JSON value from agent text — for strict-JSON
 * step contracts that a flaky model intermittently mangles. Tries, in order: the
 * balanced-scan slice (extractFencedJson — immune to nested ``` fences and trailing
 * prose), the greedy fence span, the lazy fence span — each first with strict
 * JSON.parse. If every strict parse fails, retries each candidate (plus the raw tail
 * for truncated streams) through jsonrepair, which closes the common weak-model
 * defects: a dropped quote/comma or an unterminated tail. Returns the parsed value,
 * or null when nothing yields JSON. Callers run their own shape validation, so a
 * repaired-but-wrong-shape result is still rejected downstream. Mirrors the salvage
 * chain in 06_5-agent-discovery and 08-knowledge-acquisition.
 */
export function parseJsonLoose(text: string): unknown | null {
  return parseLooseCandidate(text)?.value ?? null;
}

function parseLooseCandidate(text: string): JsonCandidate | null {
  const greedy = text.match(/```(?:json)?\s*([\s\S]*)```/i);
  const lazy = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [extractFencedJson(text), greedy?.[1], lazy?.[1]].filter(
    (c): c is string => typeof c === 'string' && c.trim().length > 0,
  );
  // Strict pass: the balanced slice wins (handles nested fences / trailing prose),
  // then the fenced spans.
  for (const c of candidates) {
    try {
      return { value: JSON.parse(c), repaired: false };
    } catch {
      // fall through to the next candidate / the salvage pass
    }
  }
  return repairCandidates(candidates, rawJsonTail(text));
}

function repairCandidates(candidates: string[], tail: string | null): JsonCandidate | null {
  // Salvage pass: jsonrepair the same candidates, plus the raw tail (the only one
  // that survives truncation). Order keeps the cleanest candidate first.
  const slices = [...candidates, tail].filter(
    (c): c is string => typeof c === 'string' && c.trim().length > 0,
  );
  for (const c of slices) {
    try {
      return { value: JSON.parse(jsonrepair(c)), repaired: true, repairedFrom: c };
    } catch {
      // fall through to the next candidate
    }
  }
  // Final tier: a weak model left an inner double-quote unescaped, which desyncs
  // both the balanced scanner and jsonrepair above. Escape inner quotes on the raw
  // tail (starts at the first bracket, so quote tracking is in sync), re-extract a
  // balanced value, and parse — strict first, then jsonrepair for any remaining
  // defect. Gated on the escape actually changing the text, so clean and
  // narration-only inputs reach `return null` exactly as before.
  if (tail) {
    const escaped = escapeInnerQuotes(tail);
    if (escaped !== tail) {
      const sliced = extractFencedJson(escaped) ?? escaped;
      try {
        return { value: JSON.parse(sliced), repaired: true, repairedFrom: tail };
      } catch {
        // fall through to the repair attempt
      }
      try {
        return { value: JSON.parse(jsonrepair(sliced)), repaired: true, repairedFrom: tail };
      } catch {
        // give up — return null below
      }
    }
  }
  return null;
}
