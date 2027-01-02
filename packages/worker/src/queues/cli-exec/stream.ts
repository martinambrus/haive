import type { ObservedModel } from './invocation-evidence.js';
/* ------------------------------------------------------------------ */
/* NDJSON stream-json parser for Claude Code / Zai / Amp               */
/* ------------------------------------------------------------------ */

import type { CliTokenUsage, CompactionEvent, InvocationToolUsage } from '@haive/shared';
import {
  claudeRequestUsage,
  record,
  requestModelCoverage,
  type RequestUsage,
  type RequestUsageCapture,
} from '../../cli-executor/request-usage.js';
import { normalizeClaudeUsage, sumTokenUsage } from '../../cli-executor/usage-extract.js';
import { createToolUsageTally, type ToolUsageTally } from '../../cli-executor/tool-usage.js';
import {
  buildOutputTruncationMessage,
  buildRateLimitRefusalMessage,
  classifyStreamFailure,
} from './failure-class.js';
import { isPlaceholderModel, type StreamModelReport } from './model-identity.js';

export const FAILURE_TEXT_LIMIT = 4000;

/** One `api_retry` event, carried verbatim. `errorStatus` is null when no HTTP response arrived
 *  at all, which is what a transport failure looks like from inside the binary. */
export interface StreamRetryInfo {
  attempt: number;
  maxRetries: number | null;
  errorStatus: number | null;
  error: string | null;
}

interface StreamJsonCollector {
  /** Feed raw stdout chunks. Parses NDJSON lines, emits progress, collects result. */
  onChunk: (chunk: string) => void;
  /** Final result text extracted from the result/success event, or null. */
  getResult: () => string | null;
  /** Whether the stream contained valid NDJSON events (vs plain JSON output). */
  isStreamJson: () => boolean;
  /** Human-readable reason when the stream ended without a success result. */
  getNoResultReason: () => string | null;
  /** True when the result event set the run-level `is_error` flag. Lets the caller
   *  prefer getNoResultReason() (the binary's own error text) over the stdout tail,
   *  which for a stream-json CLI is raw NDJSON. */
  hadResultError: () => boolean;
  /** The `error` string of the last top-level assistant event, or null. Call after getResult(). */
  getAssistantErrorCode: () => string | null;
  /** The last turn ended in a refusal (`stop_reason: "refusal"`). */
  hadRefusal: () => boolean;
  /** Bounded text of the latest turn's top-level assistant events, result and non-JSON stdout. */
  getFailureText: () => string;
  /** Concatenation of every text block from assistant events. Lets us cross-check
   *  the result event's payload against the deltas claude-code actually streamed. */
  getAssistantText: () => string;
  /** Count of stream-json lines that failed JSON.parse — non-zero means the
   *  stream got mangled (chunk corruption, partial flush, mixed protocol). */
  getMalformedLineCount: () => number;
  /** Token usage: the sum of the result events' usage when present (claude/zai — wins,
   *  each result of a steered run reports its own turn), plus assistant usage first seen
   *  after the last result, with output unknown until that turn's result. Else the sum of the per-message
   *  assistant usages (amp emits no result usage). Either way peakPromptTokens is the
   *  largest single message's prompt, and contextWindow is the window the result's modelUsage
   *  entry for the init/served model reports. Null when no usage is reported or the
   *  assistant fallback is all zero (unknown on zai/muse, not a measured zero). */
  getTokenUsage: () => CliTokenUsage | null;
  getRequestUsage: () => RequestUsageCapture;
  /** Only the overwritten duplicate distinction needs parser state; replay derives other diagnostics. */
  getRequestUsageDiagnostics: () => {
    outputOnlyContradiction: boolean;
  };
  /** Model time from the LAST `result` event's `duration_api_ms` (cumulative across a steered
   *  run's turns, like its cost; its usage is per turn). Null when no result event carried one. */
  getApiDurationMs: () => number | null;
  /** Which model this stream ASKED for vs which one ANSWERED. Two distinct
   *  channels — see StreamModelReport / model-identity.ts. Null when the stream
   *  named no model anywhere (amp's init reports `agent_mode` instead). */
  getModelIdentity: () => StreamModelReport | null;
  /** Names of the MCP servers the binary declared and could NOT start. Empty when
   *  every declared server connected, and ALSO empty for a CLI whose init event does
   *  not report them at all — absence is not evidence of failure. */
  getFailedMcpServers: () => string[];
  /** Every `compact_boundary` event the stream carried, in order. Empty for a run that
   *  did not compact AND for every CLI that emits no such event at all — absence is not
   *  evidence either way, which is why nothing branches on this. */
  getCompactions: () => CompactionEvent[];
  /** What the run USED — every `tool_use` block and the init inventory, tallied whether or
   *  not a progress callback was watching. Never null: a stream that carried no tool-bearing
   *  event finalizes as `coverage: 'none'`. */
  getToolUsage: () => InvocationToolUsage;
}

export function createStreamJsonCollector(
  onProgress?: (message: string) => void,
  onText?: (text: string) => void,
  /** Fired once, the first time a `result` event is parsed, regardless of
   *  subtype (success OR error_max_turns / context overflow / etc). The
   *  steering forwarder latches on this to close stdin so the CLI exits after
   *  its turn — keying on getResult()!==null would miss non-success results and
   *  hang until the SIGKILL timeout. */
  onResult?: () => void,
  /** Fired once per parsed `user` event that carries a `tool_result` block — the
   *  observable tool-call boundary at which Claude drains any stdin-queued steer
   *  messages. The steering tracker uses this to mark pending steers consumed. */
  onBoundary?: () => void,
  /** Fired once per parsed `system`/`api_retry` event — the binary hit a transient API failure
   *  and is backing off. The only in-band evidence that a frozen-looking terminal is waiting on
   *  the network (or a rate limit) rather than on the model. */
  onRetry?: (info: StreamRetryInfo) => void,
  /** Fired once when a retry was outstanding and ANY other event is parsed. There is no
   *  "recovered" event to key on — measured, the line after a successful retry is a plain
   *  assistant event — so the CLI producing anything else at all IS the recovery signal. A
   *  `system`/`thinking_tokens` line counts: it is the binary talking. */
  onRetryResolved?: () => void,
  /** The tool-usage tally exec-core owns for this invocation, fed the init event and every
   *  `tool_use` block. Defaults to a private one with no workdir (only relative paths
   *  classify) for callers that never persist it. */
  toolUsage: ToolUsageTally = createToolUsageTally({ workdir: null }),
  failureTextLimit = FAILURE_TEXT_LIMIT,
  options: {
    provider?: 'amp';
    onResponse?: () => void;
    onModel?: (model: ObservedModel) => void;
    /** Amp needs EOF before result; a completed top-level assistant ends its turn. */
    onTurnEnd?: () => void;
  } = {},
): StreamJsonCollector {
  let buffer = '';
  /** True between an api_retry event and the next event of any other kind. */
  let retryPending = false;
  let resultText: string | null = null;
  let resultFired = false;
  let eventCount = 0;
  let malformedLineCount = 0;
  let assistantText = '';
  let lastResultSubtype: string | null = null;
  let lastResultError: string | null = null;
  let lastResultStopReason: string | null = null;
  let lastResultErrors: string[] = [];
  // Run-level failure reported by the result event's `is_error` flag, plus the
  // text and terminal_reason that came with it. Tracked separately from
  // lastResultSubtype because the two disagree: a mid-stream API abort is
  // subtype "success" with is_error true (see the result handler).
  let resultIsError = false;
  let resultErrorText: string | null = null;
  let resultTerminalReason: string | null = null;
  // `error` of the last top-level assistant event. Every top-level assistant event overwrites it,
  // so a run that hit the error and then recovered does not carry it; a sub-agent turn is ignored.
  let lastAssistantError: string | null = null;
  // The last top-level reply ended in `stop_reason: "refusal"`. A message the CLI authored
  // (`<synthetic>`) is not a reply, so it never clears one.
  let replyRefused = false;
  let failureText = '';
  // The next diagnostic event starts a new turn, even when no second init is emitted.
  let failureTurnEnded = false;
  let resultUsage: CliTokenUsage | null = null;
  let resultCount = 0;
  let strictWholeRun: RequestUsage | null = null;
  let resultOutputKnown = false;
  let initialized = false;
  const requestIssues = new Set<string>();
  let outputContradiction = false;
  let otherContradiction = false;
  // Same message ids as assistantUsageByMessage; this strict view never changes legacy totals.
  const requestsByMessage = new Map<string, RequestUsage>();
  let billedUsageByModel = new Map<string, RequestUsage | null>();
  let reportedWindow: number | null = null;
  let resultApiDurationMs: number | null = null;
  // Live fallback before the `result` event: one usage per assistant message.id, summed like the
  // CLI's own result (a message arrives as one event per content block, each repeating its usage).
  const assistantUsageByMessage = new Map<string | CliTokenUsage, CliTokenUsage>();
  const completedAmpUsage = new Set<string | CliTokenUsage>();
  const placeholderAssistantKeys = new Set<string | CliTokenUsage>();
  // Remember first sight even without usage: a late content block for an old id belongs
  // to the result that already covered it, not to the unfinished turn after that result.
  const seenAssistantKeys = new Set<string | CliTokenUsage>();
  let assistantKeysAtLastResult = new Set<string | CliTokenUsage>();
  // Model identity. `requestedModel` comes from the init event (what the binary
  // asked for) and `servedModel` from the assistant events (what the endpoint
  // returned) — they are NOT the same value and can disagree, which is the entire
  // reason both are tracked. servedModel keeps the LAST non-placeholder value, so a
  // run whose final turn is a CLI-authored `<synthetic>` error still reports the
  // real model from the turns that did come back.
  let requestedModel: string | null = null;
  const failedMcpServers = new Set<string>();
  const compactions: CompactionEvent[] = [];
  let servedModel: string | null = null;
  const billedModels = new Set<string>();
  let costUsd: number | null = null;
  let lastRateLimit: {
    status?: string;
    /** Which window was exhausted, e.g. "five_hour". Names the limit in the message. */
    rateLimitType?: string;
    /** Unix SECONDS (not ms) — the provider sends epoch seconds. */
    resetsAt?: number;
    overageStatus?: string;
    overageDisabledReason?: string;
    isUsingOverage?: boolean;
  } | null = null;

  function clearResultFailure(): void {
    lastResultSubtype = null;
    lastResultError = null;
    lastResultStopReason = null;
    lastResultErrors = [];
    resultIsError = false;
    resultErrorText = null;
    resultTerminalReason = null;
  }

  function beginFailureTurn(): void {
    if (!failureTurnEnded) return;
    failureTurnEnded = false;
    clearResultFailure();
    lastRateLimit = null;
    lastAssistantError = null;
    replyRefused = false;
    failureText = '';
  }

  function appendFailureText(text: string): void {
    failureText = (failureText + text.slice(-failureTextLimit)).slice(-failureTextLimit);
  }

  function processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      malformedLineCount++;
      // The CLI's own plain stdout is diagnostic output, unlike nested JSON tool payloads.
      // After a failed result it can also be shutdown output: keep that result's structural
      // diagnosis until a parsed event proves another turn started. A successful result's
      // answer must not leak into a later plain stdout failure; a refused one counts as failed.
      if (lastResultSubtype === 'success' && !resultIsError && !refused()) beginFailureTurn();
      appendFailureText(line + '\n');
      return;
    }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      malformedLineCount++;
      return;
    }
    eventCount++;
    toolUsage.claudeEvent(event);

    const type = event.type as string;
    if (type === 'system' && event.subtype === 'init') initialized = true;
    const subtype = event.subtype as string | undefined;
    if (options.onModel) {
      const observe = (channel: ObservedModel['channel'], value: unknown) => {
        if (typeof value === 'string' && value.trim() && !isPlaceholderModel(value))
          options.onModel?.({ channel, model: value.trim(), source: 'stream-json' });
      };
      if (type === 'system' && subtype === 'init') observe('requested', event.model);
      if (type === 'assistant') observe('served', record(event.message)?.model);
      if (type === 'result')
        for (const key of Object.keys(record(event.modelUsage) ?? {})) observe('billed', key);
    }

    // Retry state. Consecutive api_retry lines (measured: attempts 1..10 arrive back to back
    // with nothing between them) keep the flag raised and only update the attempt; anything
    // else clears it.
    if (type === 'system' && subtype === 'api_retry') {
      retryPending = true;
      onRetry?.({
        // Defaulting rather than dropping the signal: an event that stopped carrying `attempt`
        // is still a retry, and "attempt 1" understates rather than invents.
        attempt: typeof event.attempt === 'number' ? event.attempt : 1,
        maxRetries: typeof event.max_retries === 'number' ? event.max_retries : null,
        errorStatus: typeof event.error_status === 'number' ? event.error_status : null,
        error: typeof event.error === 'string' ? event.error : null,
      });
    } else if (retryPending) {
      retryPending = false;
      onRetryResolved?.();
    }

    if (
      event.parent_tool_use_id == null &&
      (type === 'assistant' ||
        type === 'result' ||
        type === 'rate_limit_event' ||
        (type === 'system' && subtype === 'init'))
    ) {
      beginFailureTurn();
    }

    if (type === 'rate_limit_event' && event.parent_tool_use_id == null) {
      const info = event.rate_limit_info as typeof lastRateLimit;
      if (info) lastRateLimit = info;
    }

    // The init event names the model the binary resolved from its own config/env.
    // First one wins: a session emits exactly one, and a later one would be a new
    // session rather than a correction.
    if (type === 'system' && subtype === 'init' && requestedModel === null) {
      if (typeof event.model === 'string' && event.model.trim()) {
        requestedModel = event.model.trim();
      }
      // The same event lists every MCP server the binary was configured with and whether it
      // started. A server that did not is a run missing a capability the step asked for —
      // MEASURED: a browser-verification round whose chrome-devtools server lost a race with
      // a cold npm cache ran with no browser at all and still reported a clean pass.
      //
      // Matches the literal 'failed' rather than "anything not connected": those are the two
      // values observed, and a status we have not seen (a future 'pending', say) must not be
      // read as a fault and re-run the work. A miss falls through to today's behaviour.
      if (Array.isArray(event.mcp_servers)) {
        for (const entry of event.mcp_servers) {
          const server = entry as { name?: unknown; status?: unknown };
          if (server?.status === 'failed' && typeof server.name === 'string' && server.name.trim())
            failedMcpServers.add(server.name.trim());
        }
      }
    }

    // Context compaction. The binary drops the middle of its own transcript when the window
    // fills and carries on, so a step that compacted is still reasoning about state it can no
    // longer see — and until now nothing here read the event that says so.
    //
    // Recorded, never acted on. MEASURED before this shipped: of 2,884 stream logs on the dev
    // install, ZERO carried this event, while api_retry (an equally rare `system` subtype)
    // appears in 3 and only 4 rows are long enough to hit stream-log-buffer's elision cap. So
    // 2,880 complete logs saw no compaction, and anything built on top of that would be built
    // for something nobody has observed. This is what turns that into a number.
    //
    // Fields are read defensively for the same reason the api_retry branch defaults its own:
    // the event's PRESENCE is the signal, and an event that stopped carrying `pre_tokens` is
    // still a compaction. Dropping it would hide the only evidence the run leaves behind.
    if (type === 'system' && subtype === 'compact_boundary') {
      const meta = (event.compact_metadata ?? {}) as Record<string, unknown>;
      const int = (v: unknown): number | null =>
        typeof v === 'number' && Number.isFinite(v) ? v : null;
      compactions.push({
        trigger: typeof meta.trigger === 'string' && meta.trigger ? meta.trigger : null,
        preTokens: int(meta.pre_tokens),
        postTokens: int(meta.post_tokens),
        cumulativeDroppedTokens: int(meta.cumulative_dropped_tokens),
        durationMs: int(meta.duration_ms),
      });
    }

    // Accumulate this turn's text blocks: a message can arrive one content block per event.
    // Protocol fields, tool payloads and sub-agent output never reach the text fallback.
    if (event.parent_tool_use_id == null) {
      if (type === 'assistant') {
        const content = record(event.message)?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const b = record(block);
            if (b?.type === 'text' && typeof b.text === 'string') appendFailureText(b.text);
          }
        }
      } else if (type === 'result') {
        const text =
          typeof event.result === 'string' && event.result.trim()
            ? event.result
            : typeof event.error === 'string' && event.error.trim()
              ? event.error
              : Array.isArray(event.errors)
                ? event.errors.filter((e): e is string => typeof e === 'string').join('; ') ||
                  failureText
                : failureText;
        failureText = text.slice(-failureTextLimit);
        failureTurnEnded = true;
      }
    }

    // Extract final result
    if (type === 'result' && event.parent_tool_use_id == null) {
      clearResultFailure();
      resultCount++;
      assistantKeysAtLastResult = new Set(seenAssistantKeys);
      const strictResult = claudeRequestUsage(event.usage, 'result', null);
      strictWholeRun = strictResult;
      if (!strictResult) requestIssues.add('invalid-result-usage');
      resultOutputKnown = strictResult?.outputTokens != null;
      if (!resultFired) {
        resultFired = true;
        onResult?.();
      }
      if (typeof subtype === 'string') lastResultSubtype = subtype;
      // Usage rides the result event on ANY subtype (an error_max_turns run
      // still burned tokens) — capture before the success early-return.
      // Each result's usage covers its own turn while cost and modelUsage are cumulative
      // (measured on claude-code 2.1.323), so a steered run's results are summed.
      const usage = normalizeClaudeUsage(event.usage);
      if (usage) resultUsage = sumTokenUsage(resultUsage, usage);
      if (typeof event.duration_api_ms === 'number' && Number.isFinite(event.duration_api_ms)) {
        resultApiDurationMs = event.duration_api_ms;
      }
      if (typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd)) {
        costUsd = event.total_cost_usd;
      }
      // modelUsage is keyed by model and lists EVERY model billed for the run,
      // including side calls the CLI makes on its own (claude-code bills a haiku
      // call for session titling). The keys are not an identity source (grok bills under
      // `grok-4.6-build` while serving `grok-4.6`); only the init or served model's entry
      // gives the window.
      // Keep the latest cumulative billed totals separate from identity and legacy usage.
      // The billing ledger also includes CLI-owned calls outside result.usage.
      billedUsageByModel = new Map(
        Object.entries(record(event.modelUsage) ?? {}).map(([model, raw]) => {
          const u = record(raw);
          return [
            model,
            claudeRequestUsage(
              {
                input_tokens: u?.inputTokens,
                output_tokens: u?.outputTokens,
                cache_read_input_tokens: u?.cacheReadInputTokens,
                cache_creation_input_tokens: u?.cacheCreationInputTokens,
              },
              model,
              model,
            ),
          ];
        }),
      );
      const modelUsage = event.modelUsage as Record<string, unknown> | undefined;
      if (modelUsage && typeof modelUsage === 'object') {
        for (const key of Object.keys(modelUsage)) {
          if (key.trim() && !isPlaceholderModel(key)) billedModels.add(key.trim());
        }
        for (const key of [requestedModel, servedModel]) {
          if (key === null) continue;
          const entry = modelUsage[key];
          const w =
            typeof entry === 'object' && entry !== null
              ? (entry as Record<string, unknown>).contextWindow
              : null;
          if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
            reportedWindow = w;
            break;
          }
        }
      }
      // Some CLIs (e.g. amp) put a human-readable failure reason on the result
      // event's `error` field — surface it instead of the bare subtype.
      if (typeof event.error === 'string' && event.error.trim()) {
        lastResultError = event.error.trim();
      }
      // grok reports a reply cut at the output limit as stop_reason "max_tokens" with the text in
      // `errors[]` rather than `error`; the claude binary's own results carry "stop_sequence".
      if (typeof event.stop_reason === 'string') lastResultStopReason = event.stop_reason;
      if (Array.isArray(event.errors)) {
        lastResultErrors = event.errors
          .filter((e): e is string => typeof e === 'string')
          .map((e) => e.replace(/\s+/g, ' ').trim())
          .filter((e) => e.length > 0);
      }
      // `is_error` is the RUN-LEVEL outcome flag and is the authoritative failure
      // signal; `subtype` is not. The claude binary reports a mid-stream API abort
      // as subtype "success" WITH is_error true, putting the error text in `result`.
      // MEASURED against ollama.com stalling mid-response:
      //   {"subtype":"success","is_error":true,"terminal_reason":"api_error",
      //    "result":"API Error: The response stopped arriving. ..."}
      // Keying the success branch on subtype alone stored that error string as the
      // model's ANSWER (and, on the exit-0 variant, fed it to the step's parser as a
      // real reply) while dropping providerErrorScan, blinding classifyProviderFatal.
      //
      // Read ONLY from the `result` event: `is_error` also appears on tool_result
      // blocks inside `user` events, where it means one tool call failed and says
      // nothing about the run — a successful claude-code run legitimately carries
      // several of those (verified on f5933ed9, is_error:false at the result event).
      if (event.is_error === true) resultIsError = true;
      if (typeof event.terminal_reason === 'string' && event.terminal_reason.trim()) {
        resultTerminalReason = event.terminal_reason.trim();
      }
      // On a failed run `result` holds the error text, not an answer — keep it for
      // the reason message rather than letting it become the result payload.
      if (resultIsError && typeof event.result === 'string' && event.result.trim()) {
        resultErrorText = event.result.trim();
      }
      if (subtype === 'success' && !resultIsError && typeof event.result === 'string') {
        resultText = event.result;
        return;
      }
    }

    // Always collect assistant text deltas — used as a cross-check against the
    // result event when downstream parsing fails.
    if (type === 'assistant') {
      if (event.parent_tool_use_id == null) {
        lastAssistantError = typeof event.error === 'string' ? event.error : null;
        const reply = record(event.message);
        if (reply?.stop_reason === 'refusal') replyRefused = true;
        else if (typeof reply?.model !== 'string' || !isPlaceholderModel(reply.model))
          replyRefused = false;
      }
      const message = record(event.message);
      // CLI diagnostics still feed failure classification, but neither callback may signal handoff.
      const providerReply =
        message &&
        event.error == null &&
        message.error == null &&
        (typeof message.model !== 'string' || !isPlaceholderModel(message.model));
      if (providerReply) options.onResponse?.();
      const id = typeof message?.id === 'string' && message.id.trim() ? message.id : null;
      const model =
        typeof message?.model === 'string' &&
        message.model.trim() &&
        !isPlaceholderModel(message.model)
          ? message.model.trim()
          : null;
      const request = claudeRequestUsage(message?.usage ?? event.usage, id ?? '', model);
      if (!id) requestIssues.add('missing-request-id');
      if (!model) requestIssues.add('missing-request-model');
      if (!request) requestIssues.add('invalid-request-usage');
      if (resultCount > 0) requestIssues.add('request-after-result');
      if (id && request) {
        const previous = requestsByMessage.get(id);
        if (previous && JSON.stringify(previous) !== JSON.stringify(request)) {
          requestIssues.add('contradictory-request');
          const { outputTokens: previousOutput, ...previousPrompt } = previous;
          const { outputTokens: nextOutput, ...nextPrompt } = request;
          if (JSON.stringify(previousPrompt) === JSON.stringify(nextPrompt))
            outputContradiction ||= previousOutput !== nextOutput;
          else otherContradiction = true;
        }
        requestsByMessage.set(id, request);
      }
      const msg = event.message as Record<string, unknown> | undefined;
      // What actually answered. Placeholders are skipped: claude-code emits
      // model:"<synthetic>" with zero usage for messages IT authored (e.g. an API
      // error), and taking that would report "<synthetic>" as the model of every
      // failed run — measured on an OpenRouter 402.
      if (typeof msg?.model === 'string' && msg.model.trim() && !isPlaceholderModel(msg.model)) {
        servedModel = msg.model.trim();
      }
      // Amp's usage placement is undocumented — accept both message.usage and
      // a top-level usage, preferring message.usage, counted ONCE per message.
      const usage = normalizeClaudeUsage(msg?.usage ?? event.usage);
      // An event without a usable id (amp) is its own message.
      // Amp measures output for completed tool-use and end-turn assistants. Only end_turn
      // closes stdin: a completed tool call still needs the rest of its turn to run.
      const ampAssistantCompleted =
        options.provider === 'amp' &&
        event.parent_tool_use_id == null &&
        event.error == null &&
        (msg?.stop_reason === 'end_turn' || msg?.stop_reason === 'tool_use');
      const key = typeof msg?.id === 'string' && msg.id ? msg.id : usage;
      if (key) seenAssistantKeys.add(key);
      if (usage && key) {
        assistantUsageByMessage.set(key, usage);
        if (typeof msg?.model === 'string' && isPlaceholderModel(msg.model))
          placeholderAssistantKeys.add(key);
        else placeholderAssistantKeys.delete(key);
        const rawUsage = record(msg?.usage ?? event.usage);
        if (
          ampAssistantCompleted &&
          typeof rawUsage?.output_tokens === 'number' &&
          Number.isFinite(rawUsage.output_tokens) &&
          rawUsage.output_tokens >= 0
        )
          completedAmpUsage.add(key);
        else completedAmpUsage.delete(key);
      }
      const content = msg?.content as unknown[] | undefined;
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') {
            assistantText += b.text;
            if (providerReply) onText?.(b.text);
          } else if (b.type === 'tool_use' && typeof b.name === 'string') {
            const toolName = b.name;
            const input = b.input as Record<string, unknown> | undefined;
            // Tallied whether or not anyone is watching: the progress line is only rendered
            // for a run with a status callback, but what the run USED is a fact about it
            // either way — sub-agent and step-summary runs have no callback.
            if (onProgress) {
              const desc = describeToolUse(toolName, input);
              if (desc) onProgress(desc);
            }
          }
        }
      }
      // Do not synthesize a result: Amp still supplies the success/error result after EOF.
      // Fire after prose so the final answer is collected before the pipe is closed.
      if (ampAssistantCompleted && msg?.stop_reason === 'end_turn') options.onTurnEnd?.();
    }

    // A `user` event carrying a tool_result marks a completed tool call — the
    // boundary at which Claude merges any stdin-queued steer messages before its
    // next turn. (Injected steers are NOT echoed verbatim here, so we key on the
    // boundary, not on matching the steer text.)
    if (type === 'user' && onBoundary) {
      const msg = event.message as Record<string, unknown> | undefined;
      const content = msg?.content as unknown[] | undefined;
      if (
        Array.isArray(content) &&
        content.some((b) => (b as Record<string, unknown> | null)?.type === 'tool_result')
      ) {
        onBoundary();
      }
    }
  }

  /** A refusal is a 200 reply, so `stop_reason` is its only signal, on a reply or on the result. */
  function refused(): boolean {
    return replyRefused || lastResultStopReason === 'refusal';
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
      // Process any remaining buffer content
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      return resultText;
    },
    isStreamJson(): boolean {
      return eventCount > 0;
    },
    getNoResultReason(): string | null {
      if (
        resultText !== null &&
        failureTurnEnded &&
        !resultIsError &&
        lastResultSubtype === 'success'
      )
        return null;
      if (eventCount === 0) return null;
      if (refused()) return 'LLM refused the request (stop_reason "refusal")';
      if (lastResultSubtype && lastResultSubtype !== 'success') {
        const cls =
          lastResultStopReason === 'max_tokens'
            ? 'output_truncated'
            : classifyStreamFailure(lastResultSubtype, lastResultError);
        const errorsDetail = lastResultErrors.join('; ');
        const detail = lastResultError
          ? `: ${lastResultError}`
          : errorsDetail
            ? `: ${errorsDetail}`
            : '';
        if (cls === 'output_truncated') {
          // The assistant hit its OUTPUT-token ceiling and the turn was cut off
          // (Amp/grok max_tokens). The fix is to emit less per call, not to
          // retry the same oversized request — see failure-class.ts.
          return buildOutputTruncationMessage(`subtype "${lastResultSubtype}"${detail}`);
        }
        if (cls === 'context_overflow') {
          return `LLM stopped: the prompt exceeded the model's context window (subtype "${lastResultSubtype}"${detail}). Reduce the prompt size or clear prior context.`;
        }
        return `LLM stream ended with result subtype "${lastResultSubtype}"${detail}`;
      }
      // Rate limit FIRST — ahead of the is_error branch below, which would otherwise
      // claim these runs and report them as a generic failure. `rate_limit_info.status`
      // is the STRUCTURED signal that the request was refused; the provider's prose is
      // not. The old guard also required `isUsingOverage`, which only says whether the
      // account was on overage when it was refused — orthogonal to being refused at all.
      // MEASURED on the 22 rows this missed: every one carries status "rejected" and
      // NONE has isUsingOverage, so the structured path never fired and they fell
      // through to prose. "You've hit your limit" (unlike the "session limit" variant)
      // matches no RATE_LIMIT_RE alternative, so they ended up unclassified — no
      // rate-limit headline, no provider-outage watch, just a bare CLI failure.
      // The message keeps a literal "rate limit" so classifyProviderFatal still matches.
      if (lastRateLimit?.status === 'rejected') {
        return buildRateLimitRefusalMessage(lastRateLimit);
      }
      if (lastRateLimit?.overageStatus === 'rejected' && lastRateLimit.isUsingOverage) {
        return buildRateLimitRefusalMessage({
          rateLimitType: 'overage',
          overageDisabledReason: lastRateLimit.overageDisabledReason ?? 'overage rejected',
        });
      }
      // Result event flagged is_error while carrying a "success" subtype (the
      // mid-stream API abort above). Report the binary's own error text: it is far
      // more specific than the generic fallback below, and — load-bearing — that
      // fallback's "stream ended prematurely" wording matches
      // TRANSIENT_CLI_FAILURE_RE, which would misread a provider error as a
      // killed-run and silently re-dispatch it.
      if (resultIsError) {
        const detail = resultErrorText ?? lastResultError;
        const where = resultTerminalReason ? ` (terminal_reason "${resultTerminalReason}")` : '';
        const base = `LLM run reported a failure${where}`;
        return detail ? `${base}: ${detail}` : base;
      }
      return 'LLM emitted no result event (stream ended prematurely — likely timeout, session abort, or quota rejection)';
    },
    hadResultError(): boolean {
      return resultIsError;
    },
    hadRefusal(): boolean {
      return refused();
    },
    getAssistantErrorCode(): string | null {
      return lastAssistantError;
    },
    getFailureText(): string {
      return failureText;
    },
    getAssistantText(): string {
      return assistantText;
    },
    getMalformedLineCount(): number {
      return malformedLineCount;
    },
    getFailedMcpServers(): string[] {
      return [...failedMcpServers];
    },
    getCompactions(): CompactionEvent[] {
      // Flush like getTokenUsage/getModelIdentity do, rather than reading the accumulator
      // straight: a stream cut off mid-line right after a compaction is precisely the run
      // worth recording one for, and its final event would otherwise sit unparsed in `buffer`.
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      return [...compactions];
    },
    getToolUsage(): InvocationToolUsage {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      return toolUsage.finalize('stream');
    },
    getModelIdentity(): StreamModelReport | null {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      if (requestedModel === null && servedModel === null && billedModels.size === 0) return null;
      return { requested: requestedModel, served: servedModel, billed: [...billedModels] };
    },
    getApiDurationMs(): number | null {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      return resultApiDurationMs;
    },
    getRequestUsage(): RequestUsageCapture {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      const requests = [...requestsByMessage.values()].map((r) => ({ ...r }));
      const reasons = new Set(requestIssues);
      if (!initialized) reasons.add('missing-init');
      // #1160 fixes whole-run totals by summing per-turn results. This does not prove
      // each turn's request inventory independently, so keep the one-result rule.
      if (resultCount !== 1) reasons.add('result-count');
      if (malformedLineCount > 0) reasons.add('malformed-stream');
      if (!requests.length) reasons.add('missing-requests');
      const sum = (key: 'inputTokens' | 'cacheReadTokens' | 'cacheCreationTokens') =>
        requests.reduce((n, r) => n + r[key], 0);
      const promptMatches =
        resultUsage !== null &&
        sum('inputTokens') === resultUsage.inputTokens &&
        sum('cacheReadTokens') === (resultUsage.cacheReadTokens ?? 0) &&
        sum('cacheCreationTokens') === (resultUsage.cacheCreationTokens ?? 0);
      if (!promptMatches) reasons.add('prompt-mismatch');
      const observedAllZero = requests.every((r) =>
        [r.inputTokens, r.cacheReadTokens, r.cacheCreationTokens, r.outputTokens].every(
          (n) => n === 0,
        ),
      );
      const outputKnown =
        promptMatches &&
        resultOutputKnown &&
        malformedLineCount === 0 &&
        requests.every((r) => r.outputTokens !== null) &&
        requests.reduce((n, r) => n + (r.outputTokens ?? 0), 0) === resultUsage?.outputTokens;
      if (!outputKnown) for (const r of requests) r.outputTokens = null;
      if (requests.some((r) => r.cacheCreationTokens > 0 && r.cacheCreation5mTokens === null))
        reasons.add('unknown-cache-ttl');
      const modelCoverage = requestModelCoverage(requests);
      if (modelCoverage !== 'single') reasons.add('model-coverage');
      // Reconcile the billed entry for each observed model, not every ledger key:
      // titling tokens can be outside result.usage. A differently named entry may
      // corroborate the same token vector (grok/GLM aliases), without changing identity.
      // Same-name entries may contain unobserved side calls too. Preserve their
      // excess separately; a deficit must never be rescued by another billed entry.
      const modelSums = new Map<string | null, RequestUsage>();
      for (const r of requests) {
        const prior = modelSums.get(r.model);
        if (!prior) modelSums.set(r.model, { ...r });
        else {
          prior.inputTokens += r.inputTokens;
          prior.cacheReadTokens += r.cacheReadTokens;
          prior.cacheCreationTokens += r.cacheCreationTokens;
          prior.outputTokens =
            prior.outputTokens !== null && r.outputTokens !== null
              ? prior.outputTokens + r.outputTokens
              : null;
        }
      }
      const billedMatches = (
        sum: RequestUsage,
        billed: RequestUsage | null | undefined,
        sameName = false,
      ) => {
        const matches = (observed: number, billed: number) =>
          sameName ? billed >= observed : billed === observed;
        return (
          billed != null &&
          matches(sum.inputTokens, billed.inputTokens) &&
          matches(sum.cacheReadTokens, billed.cacheReadTokens) &&
          matches(sum.cacheCreationTokens, billed.cacheCreationTokens) &&
          (!outputKnown ||
            (sum.outputTokens !== null &&
              billed.outputTokens !== null &&
              matches(sum.outputTokens, billed.outputTokens)))
        );
      };
      const unobservedSameModel: NonNullable<RequestUsageCapture['unobservedSameModel']> = [];
      const billedUsages = [...billedUsageByModel.values()];
      for (const [model, modelSum] of modelSums) {
        // Mixed/unknown models already withhold coverage. Probe aliases only for
        // the single observed model, keeping reconciliation linear in stream size.
        // With no same-name entry, some billed entry must carry exactly the observed
        // vector: a ledger that only holds other calls (titling, another model)
        // cannot corroborate it, so coverage stays incomplete.
        if (modelCoverage !== 'single' || billedUsageByModel.size === 0) break;
        const matches =
          model !== null && billedUsageByModel.has(model)
            ? billedMatches(modelSum, billedUsageByModel.get(model), true)
            : billedUsages.some((billed) => billedMatches(modelSum, billed));
        const sameName = model === null ? null : billedUsageByModel.get(model);
        if (matches && sameName) {
          const excess = {
            model,
            inputTokens: sameName.inputTokens - modelSum.inputTokens,
            cacheReadTokens: sameName.cacheReadTokens - modelSum.cacheReadTokens,
            cacheCreationTokens: sameName.cacheCreationTokens - modelSum.cacheCreationTokens,
            outputTokens:
              outputKnown && sameName.outputTokens !== null && modelSum.outputTokens !== null
                ? sameName.outputTokens - modelSum.outputTokens
                : null,
            // The ledger does not break its cache writes down by TTL.
            cacheCreation5mTokens:
              sameName.cacheCreationTokens === modelSum.cacheCreationTokens ? 0 : null,
            cacheCreation1hTokens:
              sameName.cacheCreationTokens === modelSum.cacheCreationTokens ? 0 : null,
          };
          if (
            excess.inputTokens > 0 ||
            excess.cacheReadTokens > 0 ||
            excess.cacheCreationTokens > 0 ||
            (excess.outputTokens ?? 0) > 0
          ) {
            unobservedSameModel.push(excess);
          }
        }
        if (!matches) reasons.add('model-usage-mismatch');
      }
      // Result buckets are authoritative even on endpoints whose assistant usage is
      // zero. Prove the whole stream separately from prompt reconciliation.
      const mainModel = requests[0]?.model ?? null;
      const wholeRunIntact =
        initialized &&
        resultCount === 1 &&
        malformedLineCount === 0 &&
        requestIssues.size === 0 &&
        modelCoverage === 'single' &&
        strictWholeRun?.outputTokens != null &&
        requests.every(
          (r) =>
            r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens <=
            strictWholeRun!.inputTokens +
              strictWholeRun!.cacheReadTokens +
              strictWholeRun!.cacheCreationTokens,
        );
      const wholeMatches = (billed: RequestUsage | null) =>
        billed != null &&
        ['inputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'outputTokens'].every(
          (key) =>
            billed[key as keyof RequestUsage] === strictWholeRun?.[key as keyof RequestUsage],
        );
      // A same-name ledger must cover exactly the priced total: hidden calls must
      // not be silently folded into a one-request or under-threshold proof.
      const wholeLedgerMatches =
        billedUsageByModel.size === 0 ||
        (mainModel !== null && billedUsageByModel.has(mainModel)
          ? wholeMatches(billedUsageByModel.get(mainModel)!)
          : [...billedUsageByModel.values()].some(wholeMatches));
      const wholeRun =
        wholeRunIntact && wholeLedgerMatches
          ? {
              usage: { ...strictWholeRun!, model: mainModel },
              requestCount: outputKnown || observedAllZero ? requests.length : null,
            }
          : undefined;
      const complete = reasons.size === 0;
      return {
        requests,
        ...(wholeRun ? { wholeRun } : {}),
        ...(complete && unobservedSameModel.length ? { unobservedSameModel } : {}),
        coverage: complete ? 'complete' : 'incomplete',
        inputConvention: 'exclusive',
        requestCount: complete ? requests.length : null,
        modelCoverage,
        reasons: [...reasons],
      };
    },
    getRequestUsageDiagnostics() {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      return { outputOnlyContradiction: outputContradiction && !otherContradiction };
    },
    getTokenUsage(): CliTokenUsage | null {
      if (buffer.trim()) {
        processLine(buffer);
        buffer = '';
      }
      // Results cover completed turns. Only new message keys after the last result can
      // add unfinished-turn usage; repeated content blocks retain one usage per message.
      let assistantUsage: CliTokenUsage | null = null;
      let postResultUsage: CliTokenUsage | null = null;
      let peakPrompt = 0;
      for (const [key, u] of assistantUsageByMessage) {
        assistantUsage = sumTokenUsage(assistantUsage, u);
        if (
          resultUsage &&
          !assistantKeysAtLastResult.has(key) &&
          !placeholderAssistantKeys.has(key)
        )
          postResultUsage = sumTokenUsage(postResultUsage, u);
        peakPrompt = Math.max(
          peakPrompt,
          u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0),
        );
      }
      // One message is one request, so the result's usage is that request's prompt even
      // when the CLI (zai, muse) puts zero usage on the assistant event.
      if (peakPrompt === 0 && assistantUsageByMessage.size === 1 && resultUsage) {
        peakPrompt =
          resultUsage.inputTokens +
          (resultUsage.cacheReadTokens ?? 0) +
          (resultUsage.cacheCreationTokens ?? 0);
      }
      const base = resultUsage ? sumTokenUsage(resultUsage, postResultUsage) : assistantUsage;
      if (!base) return null;
      // Keep placeholders unknown. Amp's completed assistant usage is independently verified;
      // every retained assistant must qualify before its summed output can be trusted.
      const ampOutputKnown =
        assistantUsageByMessage.size > 0 && completedAmpUsage.size === assistantUsageByMessage.size;
      const outputUnknown =
        postResultUsage !== null || (resultUsage === null && resultCount === 0 && !ampOutputKnown);
      const totalTokens = outputUnknown
        ? base.inputTokens + (base.cacheReadTokens ?? 0) + (base.cacheCreationTokens ?? 0)
        : base.totalTokens;
      // zai/muse emit zero-valued assistant usage even after a paid reply. Without
      // authoritative result usage, that placeholder means unknown, not measured zero.
      if (!resultUsage && totalTokens === 0) return null;
      return {
        ...base,
        ...(outputUnknown ? { outputTokens: null, totalTokens } : {}),
        ...(costUsd !== null ? { costUsd } : {}),
        ...(peakPrompt > 0 ? { peakPromptTokens: peakPrompt } : {}),
        ...(reportedWindow !== null ? { contextWindow: reportedWindow } : {}),
      };
    },
  };
}

function describeToolUse(name: string, input?: Record<string, unknown>): string | null {
  switch (name) {
    case 'Read':
    case 'read_file': {
      const filePath = (input?.file_path ?? input?.path) as string | undefined;
      return filePath ? `Reading ${filePath}` : `Reading file...`;
    }
    case 'Grep':
    case 'grep':
    case 'search': {
      const pattern = input?.pattern as string | undefined;
      return pattern ? `Searching for "${pattern}"` : 'Searching codebase...';
    }
    case 'Glob':
    case 'glob':
    case 'list_files': {
      const pat = input?.pattern as string | undefined;
      return pat ? `Finding files: ${pat}` : 'Finding files...';
    }
    case 'Write':
    case 'write_file':
    case 'Edit':
    case 'edit_file': {
      const filePath = (input?.file_path ?? input?.path) as string | undefined;
      return filePath ? `Editing ${filePath}` : 'Editing file...';
    }
    case 'Bash':
    case 'bash':
    case 'execute_command': {
      const cmd = input?.command as string | undefined;
      if (!cmd) return 'Running command...';
      const short = cmd.length > 80 ? cmd.slice(0, 77) + '...' : cmd;
      return `Running: ${short}`;
    }
    default:
      return `Using ${name}...`;
  }
}
