import { StringDecoder } from 'node:string_decoder';
import type { CliTokenUsage } from '@haive/shared';
import { record, museCodeRequestUsage } from './request-usage.js';
import {
  museCodeUsageModels,
  museCodeTokenUsage,
  type MuseCodeModelUsage,
} from './usage-extract.js';
import { unobservedToolUsage } from './tool-usage.js';

/** Production bound for the malformed-line and ignored-event counters. */
export const MUSE_CODE_MAX_DIAGNOSTIC_COUNT = 1000;

/** Native Muse exec envelopes only. MSP schema exports describe a different protocol.
 * Unknown types, including task lifecycle events, are never interpreted as tool calls. */
export function createMuseCodeCollector(
  onText?: (text: string) => void,
  { maxDiagnosticCount = MUSE_CODE_MAX_DIAGNOSTIC_COUNT }: { maxDiagnosticCount?: number } = {},
) {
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
  const billed = new Set<string>();

  function process(value: unknown): void {
    const e = record(value);
    if (
      !e ||
      typeof e.payload_type !== 'string' ||
      typeof e.record_type !== 'string' ||
      !record(e.payload)
    ) {
      malformed = Math.min(maxDiagnosticCount, malformed + 1);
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
      ignored = Math.min(maxDiagnosticCount, ignored + 1);
      return;
    }
    if (e.payload_type === 'run.lifecycle.started') return;
    if (e.payload_type === 'run.output.delta') {
      if (!terminal && typeof p.text === 'string') onText?.(p.text);
    } else if (e.payload_type === 'run.usage') {
      usage = museCodeUsageModels(p);
      for (const model of usage ?? []) if (model.model) billed.add(model.model);
    } else if (e.payload_type === 'run.terminal.completed') {
      terminal = true;
      if (typeof p.text === 'string') text = p.text;
    } else if (
      e.payload_type === 'run.terminal.failed' ||
      e.payload_type === 'run.terminal.cancelled'
    ) {
      terminal = true;
      failure = `${e.payload_type}${typeof p.reason === 'string' ? `: ${p.reason}` : ''}`;
    } else ignored = Math.min(maxDiagnosticCount, ignored + 1);
  }
  function line(raw: string): void {
    if (!raw.trim()) return;
    try {
      process(JSON.parse(raw));
    } catch {
      malformed = Math.min(maxDiagnosticCount, malformed + 1);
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
      return museCodeRequestUsage();
    },
    getModelReport() {
      tail();
      return {
        requested: null,
        served: null,
        billed: [...billed],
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
