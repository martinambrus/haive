import { describe, expect, it } from 'vitest';
import {
  buildPlannerClaimContext,
  PLANNER_CLAIM_CONTEXT_LIMITS,
} from '../src/step-engine/task-claim-planner-context.js';
import { UNTRUSTED_OPEN, UNTRUSTED_CLOSE } from '@haive/shared/step/prompts';

describe('planner claims projection', () => {
  it('pins production budgets and bounds the complete rendered block by count and UTF-8 bytes', () => {
    expect(PLANNER_CLAIM_CONTEXT_LIMITS).toEqual({ maxEntries: 100, maxBytes: 16384 });
    const block = buildPlannerClaimContext(
      { files: ['a.ts', 'b.ts', 'c.ts'], components: ['é'.repeat(30)] },
      { maxEntries: 2, maxBytes: 900 },
    );
    expect(block).toContain('a.ts');
    expect(block).toContain('b.ts');
    expect(block).not.toContain('c.ts');
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(900);
    // Same envelope, but four Unicode characters add seven bytes over one ASCII path.
    // A character-count implementation would admit this block and violate the byte budget.
    const ascii = buildPlannerClaimContext({ files: ['a'], components: [] });
    expect(
      buildPlannerClaimContext(
        { files: ['é'.repeat(4)], components: [] },
        {
          maxEntries: 2,
          maxBytes: Buffer.byteLength(ascii) + 4,
        },
      ),
    ).toBe('');
    expect(
      buildPlannerClaimContext(
        { files: ['é'.repeat(80)], components: [] },
        { maxEntries: 2, maxBytes: 100 },
      ),
    ).toBe('');
  });
  it('fences at render, filters paths that cannot survive a fence, and projects only allowed fields', () => {
    const block = buildPlannerClaimContext({
      files: ['src/a.ts', '/host/private', 'bad\u2028line', '====bad.ts'],
      components: ['Widget', UNTRUSTED_CLOSE],
      title: 'FOREIGN_TITLE',
      spec: 'FOREIGN_SPEC',
      taskId: 'FOREIGN_ID',
    } as never);
    expect(block).toContain(UNTRUSTED_OPEN);
    expect(block).toContain('Widget');
    expect(block.split(UNTRUSTED_CLOSE)).toHaveLength(2);
    for (const canary of [
      'FOREIGN_TITLE',
      'FOREIGN_SPEC',
      'FOREIGN_ID',
      '/host/private',
      'bad\u2028line',
      '====bad.ts',
    ])
      expect(block).not.toContain(canary);
    expect(block).toContain('Advisory');
  });
  it('emits no optional prompt bytes for empty claims', () => {
    expect(buildPlannerClaimContext({ files: [], components: [] })).toBe('');
  });
});
