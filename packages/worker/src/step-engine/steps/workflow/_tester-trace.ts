import { collapseToLine } from '@haive/shared';
import { redactCredentialText } from '@haive/shared/credential-scan';
import { z } from 'zod';
import { codeBlock } from '../../markdown-literal.js';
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
  screenshot: z
    .string()
    .nullable()
    .transform((value) => value ?? undefined)
    .optional(),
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
  if ([raw.action, raw.target, raw.result].some((text) => text.length > limits.bytes)) return null;
  const label = (text: string, width: number) => {
    // Strip invisible formatting before scanning so it cannot split a credential.
    const visible = text
      .toWellFormed()
      .replace(/[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]/gu, '');
    const safe = collapseToLine(redactCredentialText(visible));
    return Array.from(safe).slice(0, width).join('').trim();
  };
  const action = label(raw.action, limits.action);
  const target = label(raw.target, limits.target);
  const result = label(raw.result, limits.result);
  if (!action || !target || !result) return null;
  const row = { action, target, result };
  const path = raw.screenshot;
  // Only the basename is a display label. A query or fragment can itself
  // contain slashes, so reject it before choosing the last component.
  if (!path || path.length > limits.bytes || /[?#\p{Cc}\u2028\u2029]/u.test(path)) return row;
  const basename = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  if (basename.includes(':')) return row;
  const screenshot = label(basename, limits.screenshot);
  if (!screenshot || screenshot === '.' || screenshot === '..') return row;
  return { ...row, screenshot };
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

export const TESTER_TRACE_MARKDOWN_BYTES = 64 * 1024;

const storedPass = z.object({
  iteration: z.number().int().nonnegative(),
  applyOutput: z.object({
    method: z.literal('mcp'),
    source: z.literal('tester'),
    testerTrace: z.object({
      status: z.enum(['reported', 'unavailable']),
      rows: z.unknown(),
      omitted: z.number().int().nonnegative(),
    }),
  }),
});

function tracePass(value: unknown) {
  const parsed = storedPass.safeParse(value);
  if (!parsed.success) return null;
  const {
    iteration,
    applyOutput: { testerTrace },
  } = parsed.data;
  const { rows, omitted, status } = testerTrace;
  // Iterations are stored JSON outside the role contract. Only project recognized fields.
  if (!Array.isArray(rows) || rows.length > TESTER_TRACE_LIMITS.rows) return null;
  const trace = normalizeTrace(rows, TESTER_TRACE_LIMITS, omitted);
  if (trace.status !== status || trace.omitted !== omitted) return null;
  return { iteration, trace };
}

export function renderTesterTrace(
  round: number,
  iterations: unknown[],
  bytes = TESTER_TRACE_MARKDOWN_BYTES,
): string | undefined {
  if (!Number.isSafeInteger(round) || round < 0 || !Array.isArray(iterations)) return;
  const passes = iterations
    .map(tracePass)
    .filter((pass) => pass !== null)
    .sort((a, b) => a.iteration - b.iteration);
  if (!passes.length) return;

  const render = ({ iteration, trace }: (typeof passes)[number], count: number) => {
    const omitted = trace.omitted + trace.rows.length - count;
    const heading = `### Round ${round}, pass ${iteration} (${omitted} omitted)`;
    if (trace.status === 'unavailable') return heading + '\n\nTrace unavailable.';
    if (!count) return heading;
    const lines = trace.rows
      .slice(0, count)
      .map(
        ({ action, target, result, screenshot }, index) =>
          `${index + 1}. ${[action, target, result, screenshot].filter(Boolean).join(' → ')}`,
      );
    return heading + '\n\n' + codeBlock(lines.join('\n'));
  };

  // Reserve every heading before spending the rest on the most recent observations.
  // Count the actual Markdown because one backtick run can widen both fences.
  const sections = passes.map((pass) => render(pass, 0));
  let remaining = bytes - Buffer.byteLength(sections.join('\n\n'));
  if (remaining < 0) return;
  for (let i = passes.length - 1; i >= 0; i--) {
    const pass = passes[i]!;
    const reserved = Buffer.byteLength(sections[i]!);
    for (let count = pass.trace.rows.length; count > 0; count--) {
      const section = render(pass, count);
      const cost = Buffer.byteLength(section) - reserved;
      if (cost > remaining) continue;
      sections[i] = section;
      remaining -= cost;
      break;
    }
  }
  return sections.join('\n\n');
}
