import { describe, it, expect, vi } from 'vitest';
import {
  codeSimplifyStep,
  parseSimplifierOutput,
  parseFixupOutput,
  parallelAuthorshipLines,
} from './07a-code-simplify.js';

describe('parseSimplifierOutput', () => {
  const draft = '{"files_simplified":["a.ts"]}\n';

  it('rejects an invalid final report after a clean draft', () => {
    expect(parseSimplifierOutput(draft + '{"changes_made":[42]}')).toBeNull();
  });

  it('uses a valid final report after a draft', () => {
    expect(parseSimplifierOutput(draft + '{"no_changes_needed":true}')).toMatchObject({
      filesSimplified: [],
      noChangesNeeded: true,
    });
  });

  it('keeps the report when a supplementary block follows', () => {
    expect(parseSimplifierOutput(draft + '{"notes":"extra"}')?.filesSimplified).toEqual(['a.ts']);
  });

  it('parses a fenced JSON simplifier report', () => {
    const raw =
      'reviewed\n```json\n{"files_simplified":["a.ts","b.ts"],"changes_made":["flattened nesting"],"no_changes_needed":false}\n```';
    const p = parseSimplifierOutput(raw);
    expect(p).not.toBeNull();
    expect(p!.filesSimplified).toEqual(['a.ts', 'b.ts']);
    expect(p!.changesMade).toEqual(['flattened nesting']);
    expect(p!.noChangesNeeded).toBe(false);
  });

  it('accepts an already-parsed object (bypass stub shape)', () => {
    const p = parseSimplifierOutput({
      files_simplified: [],
      changes_made: [],
      no_changes_needed: true,
    });
    expect(p).not.toBeNull();
    expect(p!.noChangesNeeded).toBe(true);
    expect(p!.filesSimplified).toEqual([]);
  });

  it('derives no_changes_needed from an empty file list when omitted', () => {
    const p = parseSimplifierOutput('```json\n{"files_simplified":[],"changes_made":[]}\n```');
    expect(p!.noChangesNeeded).toBe(true);
    const q = parseSimplifierOutput(
      '```json\n{"files_simplified":["x.ts"],"changes_made":["y"]}\n```',
    );
    expect(q!.noChangesNeeded).toBe(false);
  });

  it('returns null on garbled or empty output', () => {
    expect(parseSimplifierOutput('no json here')).toBeNull();
    expect(parseSimplifierOutput('```json\n{broken}\n```')).toBeNull();
    expect(parseSimplifierOutput(null)).toBeNull();
    expect(parseSimplifierOutput(undefined)).toBeNull();
  });
});

describe('parseFixupOutput', () => {
  const draft = '{"fixes_needed":true,"fixes_made":["guard"]}\n';

  it('marks an invalid final report after a clean draft as incomplete', () => {
    expect(parseFixupOutput(draft + '{"fixes_made":[42]}')).toEqual({
      fixesNeeded: false,
      fixesMade: [],
      incomplete: true,
    });
  });

  it('uses a valid final report after a draft', () => {
    expect(parseFixupOutput(draft + '{"fixes_needed":false}')).toEqual({
      fixesNeeded: false,
      fixesMade: [],
    });
  });

  it('keeps the report when a supplementary block follows', () => {
    expect(parseFixupOutput(draft + '{"notes":"extra"}').fixesMade).toEqual(['guard']);
  });

  it('parses a fenced fixup report', () => {
    const p = parseFixupOutput(
      '```json\n{"fixes_needed":true,"fixes_made":["restored null check"]}\n```',
    );
    expect(p.fixesNeeded).toBe(true);
    expect(p.fixesMade).toEqual(['restored null check']);
  });

  it.each(['not json', null])('marks unreadable fixup output as incomplete (%#)', (raw) => {
    expect(parseFixupOutput(raw)).toMatchObject({ incomplete: true });
  });

  it('applies defaults for omitted fields', () => {
    const p = parseFixupOutput({ fixes_needed: false });
    expect(p.fixesMade).toEqual([]);
  });
});

vi.mock('./_change-size.js', () => ({
  recordChangeSize: async () => ({ state: 'unknown' }),
  unknownSize: () => ({ state: 'unknown' }),
}));

describe('simplification outcomes', () => {
  const ctx = { logger: { info: vi.fn(), warn: vi.fn() } } as never;
  const apply = (llmOutput: unknown, prior?: unknown) =>
    codeSimplifyStep.apply(ctx, {
      detected: {},
      iteration: prior ? 1 : 0,
      previousIterations: prior ? [{ applyOutput: prior }] : [],
      llmOutput,
    } as never);

  it('claims no files and skips fixup on an unreadable simplifier report', async () => {
    const output = await apply('not json');
    expect(output).toMatchObject({
      ran: true,
      source: 'stub',
      incomplete: true,
      filesSimplified: [],
      noChangesNeeded: false,
    });
    expect(
      await codeSimplifyStep.loop!.shouldContinue({ applyOutput: output, iteration: 0 } as never),
    ).toBe(false);
  });

  it('keeps the simplifier edits and stops on an unreadable fixup report', async () => {
    const output = await apply('not json', await apply({ files_simplified: ['a.ts'] }));
    expect(output).toMatchObject({
      ran: true,
      source: 'fixup',
      incomplete: true,
      filesSimplified: ['a.ts'],
      fixesMade: [],
    });
    expect(
      await codeSimplifyStep.loop!.shouldContinue({ applyOutput: output, iteration: 1 } as never),
    ).toBe(false);
  });

  it('keeps a readable no-change report complete', async () => {
    const output = await apply({ no_changes_needed: true });
    expect(output).toMatchObject({ source: 'simplifier', noChangesNeeded: true });
    expect(output).not.toHaveProperty('incomplete');
  });
});

describe('parallelAuthorshipLines', () => {
  it('names the coder and level counts for a DAG task', () => {
    const lines = parallelAuthorshipLines({ issues: 7, levels: 3 });
    expect(lines.join('\n')).toContain('7 agents across 3 dependency levels');
    expect(lines.join('\n')).toContain('isolated worktree');
  });

  it('says nothing for single-agent work, or a detect payload written before the field', () => {
    expect(parallelAuthorshipLines(null)).toEqual([]);
    expect(parallelAuthorshipLines(undefined)).toEqual([]);
  });

  it('says nothing for a one-issue DAG — there is no cross-issue boundary', () => {
    expect(parallelAuthorshipLines({ issues: 1, levels: 1 })).toEqual([]);
  });
});
