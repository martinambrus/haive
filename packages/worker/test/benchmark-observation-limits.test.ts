import { describe, expect, it } from 'vitest';
import { MAX_RUN_HELPER_NAMES } from '../src/benchmark/child-protocol.js';
import {
  LimitsRefusal,
  assertLimitsPinned,
  limitsIdentity,
  type ObservationLimits,
} from '../src/benchmark/observation-limits.js';

const base = (): ObservationLimits => ({
  timeoutMs: 600_000,
  maxRawBytes: 1_048_576,
  caps: { memoryMb: 2048, cpus: 2, pidsLimit: 512 },
  tmpfsBytes: 67_108_864,
  helperCount: 4,
});
const hashOf = (l: ObservationLimits): string => limitsIdentity(l).hash;
const code = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(LimitsRefusal);
    return (e as LimitsRefusal).code;
  }
  return undefined;
};

describe('limitsIdentity', () => {
  it('is a sha256 hex over a versioned payload', () => {
    const id = limitsIdentity(base());
    expect(id.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(id.payload).toMatchObject({ version: 1, timeoutMs: 600_000, helperCount: 4 });
    expect(hashOf(base())).toBe(id.hash);
  });

  const changes: Array<[string, (l: ObservationLimits) => void]> = [
    ['timeoutMs', (l) => void (l.timeoutMs += 1)],
    ['maxRawBytes', (l) => void (l.maxRawBytes += 1)],
    ['memoryMb', (l) => void (l.caps.memoryMb += 1)],
    ['cpus', (l) => void (l.caps.cpus += 0.5)],
    ['pidsLimit', (l) => void (l.caps.pidsLimit += 1)],
    ['tmpfsBytes', (l) => void (l.tmpfsBytes += 1)],
    ['helperCount', (l) => void (l.helperCount += 1)],
  ];
  it.each(changes)('changes when %s changes', (_n, mutate) => {
    const l = base();
    mutate(l);
    expect(hashOf(l)).not.toBe(hashOf(base()));
  });

  it('is stable across key order', () => {
    const a = base();
    const b: ObservationLimits = {
      helperCount: a.helperCount,
      tmpfsBytes: a.tmpfsBytes,
      caps: { pidsLimit: a.caps.pidsLimit, cpus: a.caps.cpus, memoryMb: a.caps.memoryMb },
      maxRawBytes: a.maxRawBytes,
      timeoutMs: a.timeoutMs,
    };
    expect(hashOf(b)).toBe(hashOf(a));
  });

  const invalid: Array<[string, (l: ObservationLimits) => void]> = [
    ['zero timeout', (l) => void (l.timeoutMs = 0)],
    ['negative timeout', (l) => void (l.timeoutMs = -1)],
    ['NaN timeout', (l) => void (l.timeoutMs = Number.NaN)],
    ['infinite maxRawBytes', (l) => void (l.maxRawBytes = Infinity)],
    ['zero memory', (l) => void (l.caps.memoryMb = 0)],
    ['zero cpus', (l) => void (l.caps.cpus = 0)],
    ['zero pids', (l) => void (l.caps.pidsLimit = 0)],
    ['zero tmpfs', (l) => void (l.tmpfsBytes = 0)],
    ['fractional helperCount', (l) => void (l.helperCount = 1.5)],
    ['negative helperCount', (l) => void (l.helperCount = -1)],
    ['helperCount above the bound', (l) => void (l.helperCount = MAX_RUN_HELPER_NAMES + 1)],
  ];
  it.each(invalid)('refuses %s', (_n, mutate) => {
    const l = base();
    mutate(l);
    expect(code(() => limitsIdentity(l))).toBe('limits_invalid');
  });

  it('pins the helper bound to MAX_RUN_HELPER_NAMES', () => {
    const l = base();
    l.helperCount = MAX_RUN_HELPER_NAMES;
    expect(() => limitsIdentity(l)).not.toThrow();
    l.helperCount = 0;
    expect(() => limitsIdentity(l)).not.toThrow();
  });
});

describe('assertLimitsPinned', () => {
  it('passes on the pinned hash and refuses any other', () => {
    expect(() => assertLimitsPinned(base(), hashOf(base()))).not.toThrow();
    const l = base();
    l.caps.pidsLimit += 1;
    expect(code(() => assertLimitsPinned(l, hashOf(base())))).toBe('limits_mismatch');
  });

  it('carries a fixed code only', () => {
    const e = new LimitsRefusal('limits_mismatch');
    expect(e.message).toBe('limits_mismatch');
  });
});
