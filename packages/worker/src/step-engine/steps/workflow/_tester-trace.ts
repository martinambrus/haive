import { collapseToLine } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { z } from 'zod';
import type { selectCheckReport } from './_agent-json.js';

export const TESTER_TRACE_LIMITS = {
  rows: 40,
  bytes: 8 * 1024,
  action: 32,
  target: 120,
  result: 200,
  screenshot: 96,
};

type Limits = typeof TESTER_TRACE_LIMITS;
const traceRow = z.object({
  action: z.string(),
  target: z.string(),
  result: z.string(),
  screenshot: z.string().optional(),
});
type TraceRow = z.infer<typeof traceRow>;

export interface TesterTrace {
  status: 'reported' | 'unavailable';
  rows: TraceRow[];
  omitted: number;
}

function readRow(value: unknown, limits: Limits): TraceRow | null {
  const parsed = traceRow.safeParse(value);
  if (!parsed.success) return null;
  const raw = parsed.data;
  // Reject oversized input whole so no unscanned prefix can survive clipping.
  if (Object.values(raw).some((text) => text && text.length > limits.bytes)) return null;
  const label = (text: string, width: number) => {
    const safe = collapseToLine(redactCredentialText(text.toWellFormed()));
    return Array.from(safe).slice(0, width).join('').trim();
  };
  const action = label(raw.action, limits.action);
  const target = label(raw.target, limits.target);
  const result = label(raw.result, limits.result);
  if (!action || !target || !result) return null;
  if (raw.screenshot === undefined) return { action, target, result };
  // A reported reference is a basename, never a path for the gallery to resolve.
  if (/[\\/:?#\p{Cc}\u2028\u2029]/u.test(raw.screenshot)) return null;
  const screenshot = label(raw.screenshot, limits.screenshot);
  if (!screenshot || screenshot === '.' || screenshot === '..') return null;
  return { action, target, result, screenshot };
}

function normalizeTrace(input: unknown[], limits: Limits, omitted = 0): TesterTrace {
  const rows: TraceRow[] = [];
  for (const value of input.slice(0, limits.rows)) {
    const row = readRow(value, limits);
    if (row) rows.push(row);
  }
  // The byte budget includes JSON escaping and the count itself. Keep whole actions.
  const trace: TesterTrace = {
    status: 'reported',
    rows,
    omitted: omitted + input.length - rows.length,
  };
  while (rows.length && Buffer.byteLength(JSON.stringify(trace)) > limits.bytes) {
    rows.pop();
    trace.omitted++;
  }
  if (!rows.length) trace.status = 'unavailable';
  return trace;
}

export function readTesterTrace(
  report: ReturnType<typeof selectCheckReport>,
  overrides: Partial<Limits> = {},
): TesterTrace {
  const trace = report && !report.cut ? report.candidate.trace : undefined;
  return normalizeTrace(Array.isArray(trace) ? trace : [], {
    ...TESTER_TRACE_LIMITS,
    ...overrides,
  });
}
