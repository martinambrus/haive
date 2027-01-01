import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createMuseCodeCollector,
  extractMuseCodeOutput,
  MUSE_CODE_MAX_DIAGNOSTIC_COUNT,
} from '../src/cli-executor/muse-code-stream.js';

const fixture = (name = 'plain') =>
  readFileSync(
    new URL(`./fixtures/muse-code/1.5.5-R11585.1/jsonl/echo-${name}.jsonl`, import.meta.url),
    'utf8',
  );
const events = () =>
  fixture()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const encode = (records: unknown[]) => records.map((e) => JSON.stringify(e)).join('\n');

describe('measured Muse exec JSONL', () => {
  it.each(['plain', 'prompt-file', 'unicode'])('extracts terminal prose from %s', (name) => {
    const source = fixture(name);
    const terminal = source
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((e) => e.payload_type === 'run.terminal.completed');
    const out = extractMuseCodeOutput(source);
    expect(out.text).toBe(terminal.payload.text);
    expect(out.eventCount).toBeGreaterThan(0);
    expect(out.terminalFailure).toBeNull();
    expect(out.tokenUsage).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
    });
    expect(out.requestUsage.inputConvention).toBe('unknown');
    expect(out.requestUsage.requests).toBeNull();
  });
  it('handles every byte boundary in UTF-8, no newline, and streams only deltas', () => {
    const c = createMuseCodeCollector();
    for (const byte of Buffer.from(fixture('unicode').trimEnd())) c.onChunk(Buffer.from([byte]));
    expect(c.getResult()).toContain('日本語 🐈');
    const live: string[] = [];
    const d = createMuseCodeCollector((t) => live.push(t));
    d.onChunk(fixture());
    expect(live).toEqual(['echo: T1055 local echo only']);
  });
  it('does not turn a delta, tool text or an incomplete stream into an answer', () => {
    const c = createMuseCodeCollector();
    c.onChunk(encode(events().filter((e) => e.payload_type !== 'run.terminal.completed')));
    expect(c.getResult()).toBeNull();
    expect(c.getNoResultReason()).toContain('without a terminal');
  });
  it('ignores future types and non-event text, bounds diagnostics, deduplicates ids', () => {
    const c = createMuseCodeCollector(undefined, { maxDiagnosticCount: 4 });
    const source = events();
    c.onChunk(
      'diagnostic\n'.repeat(6) +
        encode([
          ...source,
          ...source,
          {
            id: 'future',
            record_type: 'event',
            payload_type: 'future.tool',
            payload: { text: 'wrong' },
          },
        ]),
    );
    expect(c.getEventCount()).toBe(source.length + 1);
    expect(c.getIgnoredEventCount()).toBeGreaterThan(0);
    expect(c.getMalformedLineCount()).toBe(4);
    expect(MUSE_CODE_MAX_DIAGNOSTIC_COUNT).toBe(1000);
    expect(c.getResult()).toBe('echo: T1055 local echo only');
    expect(c.getToolUsage().coverage).toBe('none');
  });
  it('replaces usage snapshots rather than summing cumulative repeats; missing stays unknown', () => {
    const source = events();
    const u = structuredClone(source.find((e) => e.payload_type === 'run.usage'));
    u.id = 'later';
    u.payload.models[0].input_tokens = 20;
    u.payload.models[0].output_tokens = 4;
    const c = createMuseCodeCollector();
    c.onChunk(encode([...source, u, u]));
    expect(c.getTokenUsage()?.inputTokens).toBe(20);
    expect(c.getNativeUsage()?.[0]?.model).toBeNull();
    delete u.payload.models[0].input_tokens;
    u.id = 'missing';
    c.onChunk('\n' + encode([u]));
    expect(c.getNativeUsage()?.[0]?.inputTokens).toBeNull();
    expect(c.getTokenUsage()).toBeNull();
  });
  it('does not promote usage model keys to served model', () => {
    const source = events();
    source.find((e) => e.payload_type === 'run.usage').payload.models[0].model = 'billing-label';
    const c = createMuseCodeCollector();
    c.onChunk(encode(source));
    expect(c.getModelReport()).toEqual({
      requested: null,
      served: null,
      billed: ['billing-label'],
    });
  });
  it.each(['failed', 'cancelled'])(
    'synthetic %s terminal suppresses partial text even on exit zero',
    (terminal) => {
      const source = events();
      const e = source.find((e) => e.payload_type === 'run.terminal.completed');
      e.payload_type = `run.terminal.${terminal}`;
      e.payload.terminal = terminal;
      e.payload.reason = 'synthetic control';
      const c = createMuseCodeCollector();
      c.onChunk(encode(source));
      expect(c.getResult()).toBeNull();
      expect(c.getTerminalFailure()).toContain(terminal);
    },
  );
  it('ignores malformed JSON values and finalizes an empty stream as incomplete', () => {
    const c = createMuseCodeCollector();
    c.onChunk('null\n[]\n{}\n');
    expect(c.isJsonl()).toBe(false);
    expect(c.getResult()).toBeNull();
    expect(c.getNoResultReason()).toContain('without a terminal');
  });
  it('does not consume an incomplete line during live usage polling or accept another command', () => {
    const source = events();
    const c = createMuseCodeCollector();
    const raw = encode(source) + '\n';
    const cut = raw.indexOf('run.output.delta') + 8;
    c.onChunk(raw.slice(0, cut));
    c.getTokenUsage();
    c.getResult();
    c.onChunk(raw.slice(cut));
    const child = structuredClone(source.find((e) => e.payload_type === 'run.terminal.completed'));
    child.id = 'child';
    child.payload.command_id = 'other-command';
    child.payload.text = 'child answer';
    c.onChunk(encode([child]));
    expect(c.getResult()).toBe('echo: T1055 local echo only');
    expect(c.getMalformedLineCount()).toBe(0);
  });
  it('retains usage labels across snapshots and never adds snapshot totals', () => {
    const source = events();
    const u = structuredClone(source.find((e) => e.payload_type === 'run.usage'));
    u.id = 'snapshot-two';
    u.payload.models[0].model = 'second-label';
    source.find((e) => e.payload_type === 'run.usage').payload.models[0].model = 'first-label';
    const c = createMuseCodeCollector();
    c.onChunk(encode([...source, u, u]));
    expect(c.getModelReport().billed).toEqual(['first-label', 'second-label']);
    expect(c.getTokenUsage()?.totalTokens).toBe(0);
  });
});
