import type { CliTokenUsage, InvocationToolUsage } from '@haive/shared';
import { createToolUsageTally, type ToolUsageTally } from './tool-usage.js';
import { sumTokenUsage } from './usage-extract.js';

/* ------------------------------------------------------------------ */
/* NDJSON parser for `agy --output-format stream-json`                 */
/* ------------------------------------------------------------------ */
/* Events, as MEASURED against the shipped binary with a live call:
 *   init        { conversation_id, init: { cwd, tools, permission_mode } }
 *   step_update { step_update: { step_index, step_type, state, text_delta?, usage?,
 *                                tool_name?, tool_info? } }
 *   result      { result: { status: 'SUCCESS'|'ERROR', response, error?,
 *                           num_turns, duration_seconds, usage } }
 *
 * The final answer is `result.response`; `step_update.text_delta` carries it
 * incrementally for live display.
 *
 * `init` names no model, which is why antigravity's model identity still comes
 * from its --log-file rather than from this stream.
 *
 * Lives in cli-executor (no queue deps) so exec-core and the sequential sub-agent
 * runner can both import it without a layering cycle — same reason as
 * codex-jsonl.ts beside it. */

export interface AntigravityStreamCollector {
  onChunk: (chunk: string) => void;
  /** `result.response`, or null when no result event arrived. */
  getResult: () => string | null;
  /** Whether any valid event was seen (vs the plain-text output of an older
   *  binary that ignored the flag). */
  isJsonl: () => boolean;
  getTokenUsage: () => CliTokenUsage | null;
  /** Why there is no usable answer: the result's own error, or a generic
   *  premature-end. Null when a result exists. */
  getNoResultReason: () => string | null;
  /** An error can accompany a usable answer, so handoff needs a separate signal. */
  hadResultError: () => boolean;
  getMalformedLineCount: () => number;
  getEventCount: () => number;
  getToolUsage: () => InvocationToolUsage;
}

/** `input + output = total` in every observed run, and `thinking_tokens` is a
 *  SUBSET of output (61 output of which 60 thinking), so adding it would double
 *  count the reasoning. `input_tokens` excludes the cache reads (07 of the rs_test_gl run:
 *  input 60515, cache read 425198), so one request's prompt is the two together. */
function usageFrom(raw: unknown): CliTokenUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const inputTokens = num(u.input_tokens);
  const outputTokens = num(u.output_tokens);
  const total = num(u.total_tokens);
  if (inputTokens === 0 && outputTokens === 0 && total === 0) return null;
  const cacheReadTokens = num(u.cache_read_tokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: total || inputTokens + outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
  };
}

export function createAntigravityStreamCollector(
  onText?: (text: string) => void,
  toolUsage: ToolUsageTally = createToolUsageTally({ workdir: null }),
  onResponse?: () => void,
): AntigravityStreamCollector {
  let buffer = '';
  let eventCount = 0;
  let malformedLineCount = 0;
  let response: string | null = null;
  let usage: CliTokenUsage | null = null;
  // The largest single request's prompt, from the per-request step usages: the result's total
  // replaces the running sum but cannot say how large any one request was.
  let peakPrompt = 0;
  let errorText: string | null = null;
  let resultError = false;

  function processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      malformedLineCount++;
      return;
    }
    if (typeof event.event !== 'string') return;
    eventCount++;
    toolUsage.antigravityEvent(event);

    if (event.event === 'step_update') {
      const step = event.step_update as Record<string, unknown> | undefined;
      const failed = step?.state === 'ERROR' || !!step?.error;
      if (step && typeof step.text_delta === 'string' && step.text_delta.length > 0) {
        if (!failed) onResponse?.();
        onText?.(step.text_delta);
      }
      // A step's usage is one request's; the result's total supersedes the running sum.
      if (step && !response) {
        const request = usageFrom(step.usage);
        if (request) {
          if (!failed) onResponse?.();
          const prompt = request.inputTokens + (request.cacheReadTokens ?? 0);
          peakPrompt = Math.max(peakPrompt, prompt);
          const summed = sumTokenUsage(usage, request);
          usage = summed && peakPrompt > 0 ? { ...summed, peakPromptTokens: peakPrompt } : summed;
        }
      }
      return;
    }

    if (event.event === 'result') {
      const r = event.result as Record<string, unknown> | undefined;
      if (!r) return;
      const total = usageFrom(r.usage);
      if (total) usage = peakPrompt > 0 ? { ...total, peakPromptTokens: peakPrompt } : total;
      // ERROR with an empty response is how agy reports a refusal it exits 0
      // for — the case its --log-file capture exists to catch. Here it is a
      // field, so it needs no log parsing.
      if (typeof r.error === 'string' && r.error.length > 0) errorText = r.error;
      if (typeof r.response === 'string' && r.response.length > 0) response = r.response;
      else if (r.status === 'ERROR' && !errorText) errorText = 'antigravity reported ERROR';
      resultError = r.status === 'ERROR' || !!r.error;
      if (!resultError && (total || response)) onResponse?.();
    }
  }

  return {
    onChunk(chunk: string): void {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    },
    getResult: () => response,
    hadResultError: () => resultError,
    isJsonl: () => eventCount > 0,
    getEventCount: () => eventCount,
    getTokenUsage: () => usage,
    getNoResultReason: () =>
      response
        ? null
        : (errorText ??
          'antigravity stream ended without a result event (likely timeout or an aborted session)'),
    getMalformedLineCount: () => malformedLineCount,
    getToolUsage: () => toolUsage.finalize('stream'),
  };
}

/** One-shot form for the sequential sub-agent runner, which has the whole
 *  stdout in hand rather than a stream. Same parser, so the two paths cannot
 *  disagree about what a run returned. */
export function extractAntigravityStreamOutput(stdout: string): {
  eventCount: number;
  text: string | null;
  tokenUsage: CliTokenUsage | null;
} {
  const collector = createAntigravityStreamCollector();
  collector.onChunk(stdout.endsWith('\n') ? stdout : `${stdout}\n`);
  return {
    eventCount: collector.getEventCount(),
    text: collector.getResult(),
    tokenUsage: collector.getTokenUsage(),
  };
}
