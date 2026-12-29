import { describe, expect, it } from 'vitest';
import { terminalTransitionAllowed } from '../src/sandbox/codex-terminal-auth.js';
import { codexTerminalAllows } from '@haive/shared/cli-auth-state';

describe('durable Codex terminal ownership', () => {
  it('reserves the whole lifecycle and permits release only with settlement evidence', () => {
    for (const [from, to] of [
      ['draining', 'preparing'],
      ['preparing', 'active'],
      ['active', 'stopping'],
      ['stopping', 'publishing'],
    ])
      expect(terminalTransitionAllowed(from!, to!)).toBe(true);
    expect(terminalTransitionAllowed('publishing', 'released')).toBe(false);
    expect(terminalTransitionAllowed('publishing', 'released', 'published')).toBe(true);
    expect(terminalTransitionAllowed('active', 'released', 'published')).toBe(false);
    expect(terminalTransitionAllowed('blocked', 'released', 'discarded_after_writer_removal')).toBe(
      true,
    );
    expect(terminalTransitionAllowed('blocked', 'released')).toBe(false);
    expect(terminalTransitionAllowed('draining', 'released', 'never_exposed')).toBe(true);
    expect(terminalTransitionAllowed('released', 'active')).toBe(false);
  });
  it('fails closed on unknown states and allows recorded agent publication only while draining', () => {
    expect(codexTerminalAllows(undefined, 'admission')).toBe(true);
    expect(codexTerminalAllows({ state: 'released' }, 'admission')).toBe(true);
    for (const state of [
      'draining',
      'preparing',
      'active',
      'stopping',
      'publishing',
      'blocked',
      'future',
    ]) {
      expect(codexTerminalAllows({ state }, 'admission')).toBe(false);
      expect(codexTerminalAllows({ state }, 'publication')).toBe(false);
    }
    expect(codexTerminalAllows({ state: 'draining' }, 'publication', true)).toBe(true);
    expect(codexTerminalAllows({ state: 'active' }, 'publication', true)).toBe(false);
    expect(terminalTransitionAllowed('future', 'blocked')).toBe(false);
  });
});
