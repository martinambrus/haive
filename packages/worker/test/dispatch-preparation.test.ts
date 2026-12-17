import { describe, expect, it, vi } from 'vitest';
import {
  augmentSingletonPrompt,
  augmentMiningPrompt,
} from '../src/step-engine/dispatch-preparation.js';

describe('shared dispatch preparation', () => {
  it('preserves singleton augmentation order, including archive expansion', async () => {
    const calls: string[] = [];
    const add = (name: string) => async (p: string) => {
      calls.push(name);
      return `${name}(${p})`;
    };
    const result = await augmentSingletonPrompt('source', {
      attachments: true,
      expand: async () => {
        calls.push('expand');
      },
      attach: add('attachments'),
      ledger: add('ledger'),
      guidance: add('guidance'),
      terseness: add('terseness'),
    });
    expect(calls).toEqual(['expand', 'attachments', 'ledger', 'guidance', 'terseness']);
    expect(result).toBe('terseness(guidance(ledger(attachments(source))))');
  });
  it('does not expand or read attachments when the step opts out', async () => {
    const expand = vi.fn();
    const attach = vi.fn();
    expect(
      await augmentSingletonPrompt('source', {
        attachments: false,
        expand,
        attach,
        ledger: async (p) => p,
        guidance: async (p) => p,
        terseness: async (p) => p,
      }),
    ).toBe('source');
    expect(expand).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });
  it('keeps mining replay verbatim and never augments it twice', async () => {
    const ledger = vi.fn();
    const guidance = vi.fn();
    const terseness = vi.fn();
    expect(
      await augmentMiningPrompt(
        { prompt: 'already adapted', replayVerbatim: true },
        'notice',
        ledger,
        guidance,
        terseness,
      ),
    ).toBe('already adapted');
    expect(ledger).not.toHaveBeenCalled();
    expect(guidance).not.toHaveBeenCalled();
    expect(terseness).not.toHaveBeenCalled();
  });
  it('adds mining attachments before ledger, guidance and terseness', async () => {
    expect(
      await augmentMiningPrompt(
        { prompt: 'source' },
        'notice',
        async (p) => `L(${p})`,
        async (p) => `G(${p})`,
        async (p) => `T(${p})`,
      ),
    ).toBe('T(G(L(noticesource)))');
  });
});
