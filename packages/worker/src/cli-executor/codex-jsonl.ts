import type { CliTokenUsage, InvocationToolUsage, RequestUsageCapture } from '@haive/shared';
import { unknownRequestUsage, record, tokenCount } from './request-usage.js';
import { sumTokenUsage, tokenUsageFromCodexUsage } from './usage-extract.js';
import { createToolUsageTally, type ToolUsageTally } from './tool-usage.js';

/* ------------------------------------------------------------------ */
/* JSONL parser for `codex exec --json`                                */
/* ------------------------------------------------------------------ */
/* Events: thread.started, turn.started, item.* (item.completed with
 * item.type 'agent_message' carries the assistant's text), turn.completed
 * (usage {input_tokens, cached_input_tokens, output_tokens}), turn.failed,
 * error. The final answer = the LAST agent_message; multi-turn usage sums.
 * Lives in cli-executor (no deps) so both exec-core (queues/cli-exec) and
 * the sequential sub-agent runner can import it without a layering cycle. */

/** VOLATILE: codex's own wording around OpenAI's documented `incomplete_details.reason` value
 *  `max_output_tokens`, as it appears in the `turn.failed` message. Measured on codex 0.161.0
 *  exec and inferred for app-server. A reword stops matching, which test/output-truncation-codex
 *  fails on by pinning this against the recorded stream. */
export const CODEX_OUTPUT_LIMIT_MARKER = 'Incomplete response returned, reason: max_output_tokens';

export function isCodexOutputLimitMessage(message: string | null | undefined): boolean {
  return typeof message === 'string' && message.includes(CODEX_OUTPUT_LIMIT_MARKER);
}

export interface CodexJsonlCollector {
  /** Feed raw stdout chunks; parses complete JSONL lines. */
  onChunk: (chunk: string) => void;
  /** Text of the last completed agent_message, or null. */
  getResult: () => string | null;
  /** Whether any valid codex JSONL event was seen (vs plain text output). */
  isJsonl: () => boolean;
  /** Summed usage across turn.completed events, or null. */
  getTokenUsage: () => CliTokenUsage | null;
  /** Failure reason from turn.failed / error events, else a generic
   *  premature-end message. Null when a result exists. */
  getNoResultReason: () => string | null;
  getMalformedLineCount: () => number;
  /** exec has whole-turn totals, never a proven model-request count. */
  getRequestUsage: (model: string | null) => RequestUsageCapture;
  /** The message of a `turn.failed` event ('' when it carried none), else null. Unlike
   *  getNoResultReason it is set even when an agent_message streamed before the failure. */
  getTurnFailure: () => string | null;
  /** What the run USED, tallied from every `item.completed` item (commands, MCP calls,
   *  collab activity, file changes). Never null: a stream with no codex event at all
   *  finalizes as `coverage: 'none'`. */
  getToolUsage: () => InvocationToolUsage;
}

export function createCodexJsonlCollector(
  onText?: (text: string) => void,
  /** The tool-usage tally exec-core owns for this invocation. Defaults to a private one with
   *  no workdir (only relative paths classify) for callers that never persist it. */
  toolUsage: ToolUsageTally = createToolUsageTally({ workdir: null }),
  onResponse?: () => void,
): CodexJsonlCollector {
  let buffer = '';
  let eventCount = 0;
  let malformedLineCount = 0;
  let lastAgentMessage: string | null = null;
  let usageSum: CliTokenUsage | null = null;
  let lastError: string | null = null;
  let turnFailure: string | null = null;
  let startedThreads = 0;
  let completedTurns = 0;
  let strictCompletion = false;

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
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      malformedLineCount++;
      return;
    }
    eventCount++;

    const type = event.type;
    if (type === 'thread.started') startedThreads++;
    if (onResponse && (type === 'item.started' || type === 'item.completed')) {
      const item = record(event.item);
      if (
        typeof item?.type === 'string' &&
        [
          'agent_message',
          'command_execution',
          'reasoning',
          'file_change',
          'mcp_tool_call',
          'web_search',
          'todo_list',
        ].includes(item.type)
      )
        onResponse?.();
    }
    if (type === 'item.completed') {
      const item = event.item as Record<string, unknown> | undefined;
      // Completed items only: every item also arrives as `item.started` first, and counting
      // both would double every call.
      if (item && typeof item === 'object') toolUsage.codexExecItem(item);
      if (item?.type === 'agent_message' && typeof item.text === 'string') {
        lastAgentMessage = item.text;
        onText?.(item.text);
      }
      return;
    }
    if (type === 'turn.completed') {
      onResponse?.();
      completedTurns++;
      const u = record(event.usage);
      const input = tokenCount(u?.input_tokens);
      const output = tokenCount(u?.output_tokens);
      const cached = tokenCount(u?.cached_input_tokens === undefined ? 0 : u.cached_input_tokens);
      strictCompletion = input !== null && output !== null && cached !== null && cached <= input;
      usageSum = sumTokenUsage(usageSum, tokenUsageFromCodexUsage(event.usage));
      return;
    }
    if (type === 'turn.failed') {
      const err = event.error as Record<string, unknown> | undefined;
      if (typeof err?.message === 'string') lastError = err.message;
      turnFailure = typeof err?.message === 'string' ? err.message : '';
      return;
    }
    if (type === 'error' && typeof event.message === 'string') {
      lastError = event.message;
    }
  }

  function flush(): void {
    if (buffer.trim()) {
      processLine(buffer);
      buffer = '';
    }
  }

  return {
    onChunk(chunk: string): void {
      buffer += chunk;
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
      }
    },
    getResult(): string | null {
      flush();
      return lastAgentMessage;
    },
    isJsonl(): boolean {
      flush();
      return eventCount > 0;
    },
    getTokenUsage(): CliTokenUsage | null {
      flush();
      return usageSum;
    },
    getNoResultReason(): string | null {
      flush();
      if (lastAgentMessage !== null) return null;
      if (eventCount === 0) return null;
      if (lastError) return `codex turn failed: ${lastError}`;
      return 'codex emitted no agent_message (stream ended prematurely — likely timeout or abort)';
    },
    getRequestUsage(model: string | null): RequestUsageCapture {
      flush();
      const capture = unknownRequestUsage();
      if (
        !model ||
        startedThreads !== 1 ||
        completedTurns !== 1 ||
        malformedLineCount > 0 ||
        !strictCompletion ||
        !usageSum ||
        turnFailure !== null ||
        lastError !== null
      )
        return capture;
      return {
        ...capture,
        inputConvention: 'inclusive',
        modelCoverage: 'single',
        wholeRun: {
          usage: {
            model,
            inputTokens: usageSum.inputTokens,
            outputTokens: usageSum.outputTokens,
            cacheReadTokens: usageSum.cacheReadTokens ?? 0,
            cacheCreationTokens: 0,
            cacheCreation5mTokens: 0,
            cacheCreation1hTokens: 0,
          },
          requestCount: null,
        },
      };
    },
    getMalformedLineCount(): number {
      return malformedLineCount;
    },
    getTurnFailure(): string | null {
      flush();
      return turnFailure;
    },
    getToolUsage(): InvocationToolUsage {
      flush();
      return toolUsage.finalize('stream');
    },
  };
}

export interface ExtractedCodexOutput {
  text: string | null;
  tokenUsage: CliTokenUsage | null;
  eventCount: number;
  requestUsage: RequestUsageCapture;
  turnFailure: string | null;
}

/** Full-buffer JSONL extraction for the sequential sub-agent runner: feeds
 *  the collector once. eventCount === 0 means the stdout was not codex JSONL
 *  (older binary ignoring --json) — callers fall back to raw stdout. */
export function extractCodexJsonlOutput(
  stdout: string,
  model: string | null = null,
): ExtractedCodexOutput {
  const collector = createCodexJsonlCollector();
  collector.onChunk(stdout);
  const text = collector.getResult();
  return {
    text,
    requestUsage: collector.getRequestUsage(model),
    tokenUsage: collector.getTokenUsage(),
    eventCount: collector.isJsonl() ? 1 : 0,
    turnFailure: collector.getTurnFailure(),
  };
}
