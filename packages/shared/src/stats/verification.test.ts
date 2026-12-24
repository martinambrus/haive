import { describe, expect, it, vi } from 'vitest';
import {
  parseVerificationStamp,
  summarizeVerificationStamps,
  VERIFICATION_CHECKS,
} from './verification.js';

const ZERO = { passed: 0, failed: 0, not_run: 0, accepted_risk: 0, stale: 0, none: 0 };
const all = (result: string) =>
  Object.fromEntries(VERIFICATION_CHECKS.map((check) => [check, result]));
const stamp = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  round: 0,
  build: null,
  checks: all('passed'),
  ...extra,
});

describe('summarizeVerificationStamps', () => {
  it('gives nine zero rows in check order with all six results for no commits', () => {
    expect(summarizeVerificationStamps([])).toEqual({
      stamped: 0,
      unstamped: 0,
      checks: VERIFICATION_CHECKS.map((check) => ({ check, counts: ZERO })),
    });
  });

  it('counts each result per check', () => {
    const summary = summarizeVerificationStamps([
      stamp(),
      stamp({ checks: { ...all('failed'), tests: 'not_run', lint: 'accepted_risk' } }),
      stamp({ build: 'abc', checks: { ...all('stale'), tests: 'none' } }),
    ]);
    expect(summary.stamped).toBe(3);
    expect(summary.unstamped).toBe(0);
    expect(summary.checks.map((row) => row.check)).toEqual([...VERIFICATION_CHECKS]);
    expect(summary.checks[0]!.counts).toEqual({ ...ZERO, passed: 1, not_run: 1, none: 1 });
    expect(summary.checks[1]!.counts).toEqual({ ...ZERO, passed: 1, accepted_risk: 1, stale: 1 });
    expect(summary.checks[2]!.counts).toEqual({ ...ZERO, passed: 1, failed: 1, stale: 1 });
  });

  const { smoke: _smoke, ...missingCheck } = all('passed');
  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'passed'],
    ['a number', 1],
    ['version 2', stamp({ version: 2 })],
    ['a non-integer round', stamp({ round: 1.5 })],
    ['a bad build', stamp({ build: 7 })],
    ['no checks', stamp({ checks: null })],
    ['a missing check', stamp({ checks: missingCheck })],
    ['an unknown result', stamp({ checks: { ...all('passed'), qa: 'skipped' } })],
  ])('counts %s as unstamped and adds nothing', (_name, value) => {
    const summary = summarizeVerificationStamps([value]);
    expect(summary).toMatchObject({ stamped: 0, unstamped: 1 });
    expect(summary.checks.every((row) => Object.values(row.counts).every((n) => n === 0))).toBe(
      true,
    );
  });
});

describe('parseVerificationStamp acceptedBlocks', () => {
  const block = { signal: 'staleCheck', reason: 'looked' };

  it('accepts a version-1 stamp with and without valid accepted blocks', () => {
    for (const value of [
      stamp(),
      stamp({ acceptedBlocks: [block] }),
      stamp({ acceptedBlocks: [{ ...block, signal: 'checkTamper' }, block] }),
    ])
      expect(parseVerificationStamp(value)).toEqual(value);
  });

  it.each<[string, unknown]>([
    ['not a list', 'looked'],
    ['a null entry', [null]],
    ['an unknown signal', [{ ...block, signal: 'somethingElse' }]],
    ['no signal', [{ reason: 'looked' }]],
    ['no reason', [{ signal: 'staleCheck' }]],
    ['a reason that is not text', [{ ...block, reason: 3 }]],
  ])('rejects accepted blocks that are %s', (_name, acceptedBlocks) => {
    expect(parseVerificationStamp(stamp({ acceptedBlocks }))).toBeNull();
  });
});

describe('gate signal modes', () => {
  const KEYS = {
    checkTamper: 'config:workflow:gateCheckTamperMode',
    staleCheck: 'config:workflow:gateStaleCheckMode',
  } as const;
  // Read through the package barrel, untyped: these exports are the feature under test.
  const load = async () => (await import('../index.js')) as unknown as Record<string, any>;

  async function withStored(
    stored: Record<string, string> | Error,
    run: (read: (signal: string) => Promise<string>) => Promise<void>,
  ) {
    const shared = await load();
    const get = async (key: string) => {
      if (stored instanceof Error) throw stored;
      return stored[key] ?? null;
    };
    const spies = [
      vi.spyOn(shared.configService, 'get').mockImplementation(get as never),
      vi.spyOn(shared.configService, 'getFresh').mockImplementation(get as never),
    ];
    try {
      await run(shared.readGateSignalMode);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  it('names the signals and the modes', async () => {
    const constants = (await import('../constants/index.js')) as unknown as Record<string, any>;
    expect([...constants.GATE_SIGNAL_MODES]).toEqual(['off', 'observe', 'enforce']);
    expect(Object.keys(constants.GATE_SIGNALS).sort()).toEqual(['checkTamper', 'staleCheck']);
  });

  it.each(['checkTamper', 'staleCheck'] as const)('reads %s from its own key', async (signal) => {
    for (const mode of ['off', 'observe', 'enforce'])
      await withStored({ [KEYS[signal]]: mode }, async (read) => {
        expect(await read(signal)).toBe(mode);
        const other = signal === 'checkTamper' ? 'staleCheck' : 'checkTamper';
        expect(await read(other)).toBe('off');
      });
  });

  it('is off when unset, unknown or unreadable', async () => {
    for (const stored of [{}, { [KEYS.checkTamper]: 'block' }, new Error('redis is down')] as (
      Record<string, string> | Error
    )[])
      await withStored(stored, async (read) => {
        expect(await read('checkTamper')).toBe('off');
      });
  });
});
