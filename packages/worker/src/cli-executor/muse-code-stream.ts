import { StringDecoder } from 'node:string_decoder';
import type { CliTokenUsage } from '@haive/shared';
import { record, tokenCount, unknownRequestUsage } from './request-usage.js';
import { unobservedToolUsage } from './tool-usage.js';

const MAX_DIAGNOSTIC_COUNT = 1000;

export interface MuseCodeModelUsage {
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  calls: number | null;
}

/** MEASURED on echo: models is a run snapshot, not per-request evidence. Neither cache
 * inclusion nor reasoning inclusion can be inferred from its zero counters. */
export function museCodeUsageModels(raw: unknown): MuseCodeModelUsage[] | null {
  const models = record(raw)?.models;
  if (!Array.isArray(models) || !models.length) return null;
  return models.map((value) => {
    const m = record(value);
    return {
      model: typeof m?.model === 'string' ? m.model : null,
      inputTokens: tokenCount(m?.input_tokens),
      outputTokens: tokenCount(m?.output_tokens),
      cachedTokens: tokenCount(m?.cached_tokens),
      reasoningTokens: tokenCount(m?.reasoning_tokens),
      calls: tokenCount(m?.calls),
    };
  });
}

export function museCodeTokenUsage(models: MuseCodeModelUsage[] | null): CliTokenUsage | null {
  // The legacy total has no unknown representation. With nonzero or absent cache/reasoning
  // we cannot derive it without inventing their inclusion convention. Preserve native fields.
  if (
    !models?.length ||
    models.some(
      (m) =>
        m.inputTokens === null ||
        m.outputTokens === null ||
        m.cachedTokens !== 0 ||
        m.reasoningTokens !== 0,
    )
  )
    return null;
  const inputTokens = models.reduce((sum, m) => sum + m.inputTokens!, 0);
  const outputTokens = models.reduce((sum, m) => sum + m.outputTokens!, 0);
  if (!Number.isSafeInteger(inputTokens + outputTokens)) return null;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cacheReadTokens: 0 };
}

/** Native Muse exec envelopes only. MSP schema exports describe a different protocol.
 * Unknown types, including task lifecycle events, are never interpreted as tool calls. */
export function createMuseCodeCollector(onText?: (text: string) => void) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let eventCount = 0;
  let malformed = 0;
  let ignored = 0;
  let commandId: string | null = null;
  let text: string | null = null;
  let terminal = false;
  let failure: string | null = null;
  let usage: MuseCodeModelUsage[] | null = null;
  const seen = new Set<string>();

  function process(value: unknown): void {
    const e = record(value);
    if (
      !e ||
      typeof e.payload_type !== 'string' ||
      typeof e.record_type !== 'string' ||
      !record(e.payload)
    ) {
      malformed = Math.min(MAX_DIAGNOSTIC_COUNT, malformed + 1);
      return;
    }
    if (typeof e.id === 'string') {
      if (seen.has(e.id)) return;
      seen.add(e.id);
    }
    eventCount++;
    const p = record(e.payload)!;
    if (
      e.payload_type === 'run.lifecycle.started' &&
      commandId === null &&
      typeof p.command_id === 'string'
    )
      commandId = p.command_id;
    if (commandId !== null && p.command_id !== commandId) {
      ignored = Math.min(MAX_DIAGNOSTIC_COUNT, ignored + 1);
      return;
    }
    if (e.payload_type === 'run.lifecycle.started') return;
    if (e.payload_type === 'run.output.delta') {
      if (!terminal && typeof p.text === 'string') onText?.(p.text);
    } else if (e.payload_type === 'run.usage') {
      usage = museCodeUsageModels(p);
    } else if (e.payload_type === 'run.terminal.completed') {
      terminal = true;
      if (typeof p.text === 'string') text = p.text;
    } else if (
      e.payload_type === 'run.terminal.failed' ||
      e.payload_type === 'run.terminal.cancelled'
    ) {
      terminal = true;
      failure = `${e.payload_type}${typeof p.reason === 'string' ? `: ${p.reason}` : ''}`;
    } else ignored = Math.min(MAX_DIAGNOSTIC_COUNT, ignored + 1);
  }
  function line(raw: string): void {
    if (!raw.trim()) return;
    try {
      process(JSON.parse(raw));
    } catch {
      malformed = Math.min(MAX_DIAGNOSTIC_COUNT, malformed + 1);
    }
  }
  function tail(): void {
    // Live usage polling must not consume a partial JSON line. A complete final line needs
    // no newline; invalid trailing diagnostics are consumed by finish().
    if (!buffer.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(buffer);
    } catch {
      return;
    }
    buffer = '';
    process(value);
  }
  function noResult(): string | null {
    tail();
    return (
      failure ??
      (!terminal
        ? 'muse-code stream ended without a terminal event (incomplete)'
        : text === null
          ? 'muse-code terminal contained no answer'
          : null)
    );
  }
  return {
    onChunk(chunk: string | Buffer): void {
      buffer += decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      let i: number;
      while ((i = buffer.indexOf('\n')) !== -1) {
        const raw = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        line(raw);
      }
    },
    finish(): void {
      buffer += decoder.end();
      if (buffer.trim()) line(buffer);
      buffer = '';
    },
    getResult(): string | null {
      tail();
      return terminal && failure === null ? text : null;
    },
    isJsonl(): boolean {
      tail();
      return eventCount > 0;
    },
    getEventCount(): number {
      tail();
      return eventCount;
    },
    getMalformedLineCount(): number {
      return malformed;
    },
    getIgnoredEventCount(): number {
      tail();
      return ignored;
    },
    getTokenUsage(): CliTokenUsage | null {
      tail();
      return museCodeTokenUsage(usage);
    },
    getNativeUsage(): MuseCodeModelUsage[] | null {
      tail();
      return usage?.map((m) => ({ ...m })) ?? null;
    },
    getRequestUsage() {
      return unknownRequestUsage('muse-code-unmeasured-request-semantics');
    },
    getModelReport() {
      tail();
      return {
        requested: null,
        served: null,
        billed: [...new Set((usage ?? []).flatMap((m) => (m.model ? [m.model] : [])))],
      };
    },
    getToolUsage: () => unobservedToolUsage('stream'),
    getTerminalFailure(): string | null {
      tail();
      return failure;
    },
    getNoResultReason: noResult,
  };
}

export function extractMuseCodeOutput(stdout: string) {
  const c = createMuseCodeCollector();
  c.onChunk(stdout);
  c.finish();
  return {
    text: c.getResult(),
    tokenUsage: c.getTokenUsage(),
    requestUsage: c.getRequestUsage(),
    eventCount: c.getEventCount(),
    terminalFailure: c.getTerminalFailure(),
    nativeUsage: c.getNativeUsage(),
    modelReport: c.getModelReport(),
    toolUsage: c.getToolUsage(),
    incompleteReason: c.getNoResultReason(),
  };
}
