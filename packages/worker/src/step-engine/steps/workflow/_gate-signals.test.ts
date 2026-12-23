import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GATE_REASON_MAX_CHARS, type GateSignalMode } from '@haive/shared';
import { ReopenStepFormError, type StepContext } from '../../step-definition.js';
import { gate2VerifyApprovalStep } from './09-gate-2-verify-approval.js';
import {
  decideGate,
  OBSERVED_MAX_PATHS,
  standingSignals,
  type StandingSignal,
} from './_gate-signals.js';
import type { TamperHistory } from './_check-tamper.js';

const h = vi.hoisted(() => ({
  mode: 'off' as string,
  tamper: undefined as unknown,
  freshness: [] as unknown[],
  written: [] as unknown[],
}));

vi.mock('@haive/shared', async (original) => ({
  ...(await original<object>()),
  readGateSignalMode: async () => h.mode,
}));
vi.mock('./_check-tamper-store.js', async (original) => ({
  ...(await original<object>()),
  readTamperHistory: async () => h.tamper,
}));
vi.mock('./_verification-stamps.js', async (original) => ({
  ...(await original<object>()),
  loadVerificationFreshness: async () => h.freshness,
  recordGate2Tree: async () => undefined,
  withOwnedStepPass: async (_ctx: unknown, _pass: unknown, write: (tx: unknown) => unknown) =>
    write({
      insert: () => ({
        values: (row: unknown) => ({
          onConflictDoNothing: async () => {
            h.written.push(row);
          },
        }),
      }),
    }),
}));
vi.mock('../../../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<object>()),
  stopBrowserDesktop: async () => undefined,
}));
vi.mock('../../../sandbox/app-runner.js', async (original) => ({
  ...(await original<object>()),
  stopBrowserDesktop: async () => undefined,
}));

const history = (...files: string[]) =>
  ({
    records: [{ flags: files.map((file) => ({ file })), omitted: 0 }],
    omittedPasses: 0,
    omittedFlags: 0,
  }) as unknown as TamperHistory;

const tamper: StandingSignal = { signal: 'checkTamper', paths: ['tests/a.test.ts'] };
const stale: StandingSignal = { signal: 'staleCheck', checks: ['08c2-code-audit'] };
const modes = (checkTamper: GateSignalMode, staleCheck: GateSignalMode = checkTamper) => ({
  checkTamper,
  staleCheck,
});

const ctx = {
  taskId: 'task',
  taskStepId: 'step-row',
  round: 0,
  rerunGeneration: 0,
  logger: { info: () => {}, warn: () => {} },
} as unknown as StepContext;

const apply = (decision: 'approve' | 'reject', overrideReason: string) =>
  gate2VerifyApprovalStep.apply(ctx, {
    detected: {},
    formValues: { decision, overrideReason },
  } as never);

describe('gate 2 signal decision', () => {
  beforeEach(() => {
    h.written = [];
  });

  const cells = (['none', 'tamper', 'stale'] as const).flatMap((signal) =>
    (['off', 'observe', 'enforce'] as const).flatMap((mode) =>
      (['approve', 'reject'] as const).flatMap((decision) =>
        (['', 'checked by hand'] as const).map((reason) => ({
          signal,
          mode,
          decision,
          reason,
          title: `${signal} / ${mode} / ${decision} / ${reason ? 'reason' : 'no reason'}`,
        })),
      ),
    ),
  );

  it.each(cells)('table: $title', async ({ signal, mode, decision, reason }) => {
    h.mode = mode;
    h.tamper = signal === 'tamper' ? history('tests/a.test.ts') : history();
    h.freshness =
      signal === 'stale' ? [{ stepId: '08c2-code-audit', state: 'stale', round: 0 }] : [];
    const stands = signal === 'none' ? null : signal === 'tamper' ? tamper : stale;
    const blocked = mode === 'enforce' && stands !== null && decision === 'approve';

    if (blocked && !reason) {
      await expect(apply(decision, reason)).rejects.toBeInstanceOf(ReopenStepFormError);
      expect(h.written).toEqual([]);
      return;
    }
    const output = await apply(decision, reason);
    expect(output.decision).toBe(decision);
    expect(output.acceptedBlocks).toEqual(
      blocked ? [{ signal: stands!.signal, reason }] : undefined,
    );
    const observed = mode === 'observe' && stands !== null && decision === 'approve';
    expect(h.written).toEqual(
      observed
        ? [expect.objectContaining({ payload: expect.objectContaining({ signals: [stands] }) })]
        : [],
    );
  });

  it('splits two standing signals by their own mode', () => {
    expect(decideGate(modes('enforce', 'observe'), [tamper, stale], 'looked')).toEqual({
      kind: 'accepted',
      observed: [stale],
      acceptedBlocks: [{ signal: 'checkTamper', reason: 'looked' }],
    });
    expect(decideGate(modes('observe', 'enforce'), [tamper, stale], '')).toEqual({
      kind: 'refused',
      enforced: [stale],
    });
  });

  it('ignores a standing signal whose mode is off', () => {
    expect(decideGate(modes('off'), [tamper, stale], '')).toEqual({
      kind: 'observed',
      observed: [],
    });
  });

  it.each([undefined, null, 7, ['x'], '', '  \n\t '])('refuses the reason %j', (raw) => {
    expect(decideGate(modes('enforce'), [tamper], raw).kind).toBe('refused');
  });

  it('trims the reason and cuts it by code points', () => {
    expect(decideGate(modes('enforce'), [tamper], '  𝔘𝔘𝔘𝔘𝔘  ', 3)).toMatchObject({
      acceptedBlocks: [{ signal: 'checkTamper', reason: '𝔘𝔘𝔘' }],
    });
    expect(GATE_REASON_MAX_CHARS).toBe(1000);
  });

  it('lists at most the path limit and counts the rest as omitted', () => {
    expect(standingSignals(['checkTamper'], [], history('a', 'b', 'c'), 2)).toEqual([
      { signal: 'checkTamper', paths: ['a', 'b'], omitted: 1 },
    ]);
    expect(OBSERVED_MAX_PATHS).toBe(100);
  });
});
