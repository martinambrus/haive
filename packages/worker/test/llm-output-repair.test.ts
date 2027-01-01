import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  knowledgeAcquisitionStep,
  parseKbEntriesWithDiagnostic,
} from '../src/step-engine/steps/onboarding/08-knowledge-acquisition.js';
import {
  agentDiscoveryStep,
  parseLlmAgentOutputWithDiagnostic,
} from '../src/step-engine/steps/onboarding/06_5-agent-discovery.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const kbCorruptBody = readFileSync(path.join(fixturesDir, 'kb-corrupt-body.txt'), 'utf8');
const agentCorruptBody = readFileSync(path.join(fixturesDir, 'agent-corrupt-body.txt'), 'utf8');

it.each(['agents', 'knowledge', 'repaired knowledge'])(
  'logs only parse metadata for %s replies',
  (step) => {
    const output = randomBytes(8).toString('hex');
    const body =
      step === 'repaired knowledge'
        ? '{"entries":[{"id":"a","title":"' +
          output +
          '","sections":[{"heading":"h","body":"b"}]}],}'
        : '!' + output;
    const reply = '```json\n' + body + '\n```';
    const warn = vi.fn();
    const ctx = { logger: { warn } } as never;
    if (step === 'agents')
      agentDiscoveryStep.form!(ctx, { candidates: [], framework: null, language: null }, reply);
    else knowledgeAcquisitionStep.form!(ctx, { framework: null } as never, reply);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
    expect(warn).toHaveBeenCalledOnce();
    const fields = warn.mock.calls[0]![0];
    expect(fields).toMatchObject({
      bodyLength: expect.any(Number),
      errorPosition: expect.any(Number),
    });
    expect(fields).not.toHaveProperty('parseError');
    expect(fields).not.toHaveProperty('snippet');
    if (step === 'repaired knowledge') expect(fields.recoveredCount).toBe(1);
  },
);

describe('parseKbEntriesWithDiagnostic — jsonrepair salvage', () => {
  it('clean fence body parses without invoking repair', () => {
    const clean =
      '```json\n{"entries":[{"id":"a","title":"A","sections":[{"heading":"h","body":"b"}]}]}\n```';
    const { entries, diagnostic } = parseKbEntriesWithDiagnostic(clean);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe('a');
    expect(diagnostic).toBeNull();
  });

  it('salvages entries from a body that strict JSON.parse rejects', () => {
    const { entries, diagnostic } = parseKbEntriesWithDiagnostic(kbCorruptBody);
    // Prior failing run: model dropped a leading `"` mid-entry. Strict JSON.parse
    // failed at position ~359; jsonrepair should still recover most entries.
    expect(entries.length).toBeGreaterThanOrEqual(8);
    expect(diagnostic?.repaired).toBe(true);
    expect(diagnostic?.parseError).toMatch(/Expected double-quoted property name/);
    expect(diagnostic).not.toHaveProperty('snippet');
    expect(diagnostic?.recoveredCount).toBeGreaterThan(0);
  });

  it('returns a no-repair diagnostic when the body is unrecoverable', () => {
    const garbage = '```json\nthis is not json at all, not even close\n```';
    const { entries, diagnostic } = parseKbEntriesWithDiagnostic(garbage);
    expect(entries).toHaveLength(0);
    expect(diagnostic?.repaired).toBeFalsy();
  });
});

describe('06_5 agent discovery form after pre-form retries', () => {
  const detected = { candidates: [], framework: null, language: null };
  const llm = agentDiscoveryStep.llm!;

  const output = randomBytes(8).toString('hex');
  it.each([
    ['plain', output],
    ['fenced', { result: '```json\n!' + output + '\n```' }],
    ['empty', ''],
    ['blank wrapper', { result: '  \n' }],
    ['wrong object', { error: output }],
    ['wrong raw JSON', JSON.stringify({ error: output })],
    ['wrong fields', { predefined: output, custom: {} }],
    ['array', [output]],
  ] as const)('explains an unreadable %s reply after the last attempt', (_kind, reply) => {
    expect(llm.shouldRetryPreForm!(reply)).toBe(true);
    const warn = vi.fn();
    const form = agentDiscoveryStep.form!({ logger: { warn } } as never, detected, reply)!;
    expect(form.description).toContain(
      `could not read the agent's reply after ${llm.retry!.maxAttempts} attempts`,
    );
    expect(form.description).toContain('Retry');
    expect(form.description).toContain('continue without');
    expect(form.description).not.toContain('recommended by AI');
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify([form, warn.mock.calls])).not.toContain(output);
  });

  it.each([
    [output, false],
    [{ error: output }, false],
    [null, false],
    [{ predefined: { reviewer: true } }, true],
    [agentCorruptBody, true],
  ] as const)(
    'reports enrichment only for readable suggestions (#%#)',
    async (llmOutput, llmEnriched) => {
      const info = vi.fn();
      const result = await agentDiscoveryStep.apply({ logger: { info } } as never, {
        detected: { ...detected },
        formValues: {},
        iteration: 0,
        previousIterations: [],
        llmOutput,
      });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ llmEnriched }),
        expect.any(String),
      );
      expect(JSON.stringify([result, info.mock.calls])).not.toContain(output);
    },
  );

  it.each([undefined, null, { custom: [] }, '{"predefined":{},"custom":[]}', agentCorruptBody])(
    'does not report exhausted retries for missing, valid or repaired replies (#%#)',
    (reply) => {
      expect(llm.shouldRetryPreForm!(reply)).toBe(false);
      const ctx = { logger: { warn: vi.fn() } } as never;
      expect(agentDiscoveryStep.form!(ctx, detected, reply)!.description).not.toContain('Retry');
    },
  );
});

describe('parseLlmAgentOutputWithDiagnostic — jsonrepair salvage', () => {
  it('salvages predefined + custom from a body that strict JSON.parse rejects', () => {
    const { result, diagnostic } = parseLlmAgentOutputWithDiagnostic(agentCorruptBody);
    expect(result).not.toBeNull();
    expect(Object.keys(result?.predefined ?? {})).toHaveLength(10);
    expect(result?.custom?.length).toBeGreaterThanOrEqual(2);
    expect(diagnostic?.repaired).toBe(true);
    expect(diagnostic).not.toHaveProperty('snippet');
    // Strict error captured from whichever fence layout we tried last —
    // both flavors are valid signals that the model emitted invalid JSON.
    expect(diagnostic?.parseError).toMatch(
      /Expected '?,'? or '?\]'?|Unterminated string|position \d+/,
    );
  });

  it('reads the fenced answer after a wrong-shape JSON fragment in the prose', () => {
    const reply =
      'The package sets {"type":"module"} already.\n```\n{"predefined":{"a":true},"custom":[]}\n```';
    const { result } = parseLlmAgentOutputWithDiagnostic(reply, { rejectAllWrongShapes: true });
    expect(result?.predefined).toEqual({ a: true });
  });

  it('drops custom entries that are not objects', () => {
    const reply = '```json\n{"predefined":{},"custom":[null,"x",{"id":"y","label":"Y"}]}\n```';
    const { result } = parseLlmAgentOutputWithDiagnostic(reply, { rejectAllWrongShapes: true });
    expect(result?.custom).toEqual([{ id: 'y', label: 'Y' }]);
  });

  it('clean body returns no diagnostic', () => {
    const clean = '```json\n{"predefined":{"a":true},"custom":[{"id":"x","label":"X"}]}\n```';
    const { result, diagnostic } = parseLlmAgentOutputWithDiagnostic(clean);
    expect(result?.predefined).toEqual({ a: true });
    expect(result?.custom).toHaveLength(1);
    expect(diagnostic).toBeNull();
  });
});
