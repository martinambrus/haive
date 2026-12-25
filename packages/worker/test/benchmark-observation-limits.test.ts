import { describe, expect, it } from 'vitest';
import {
  CHILD_RUN_KIND,
  MAX_RUN_HELPER_NAMES,
  parseRunFrameLine,
} from '../src/benchmark/child-protocol.js';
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
    // What the run frame codec refuses: a pinned limit it would refuse burns the single send after the lease.
    ['fractional timeout', (l) => void (l.timeoutMs = 1500.5)],
    ['timeout above the frame bound', (l) => void (l.timeoutMs = 86_400_001)],
    ['fractional maxRawBytes', (l) => void (l.maxRawBytes = 10.5)],
    ['maxRawBytes above the frame bound', (l) => void (l.maxRawBytes = 268_435_457)],
    ['fractional memory', (l) => void (l.caps.memoryMb = 512.5)],
    ['fractional pids', (l) => void (l.caps.pidsLimit = 64.5)],
    ['fractional tmpfs', (l) => void (l.tmpfsBytes = 1024.5)],
    ['cpus above the frame bound', (l) => void (l.caps.cpus = 1025)],
    ['memory above the safe integers', (l) => void (l.caps.memoryMb = Number.MAX_SAFE_INTEGER + 2)],
  ];
  it.each(invalid)('refuses %s', (_n, mutate) => {
    const l = base();
    mutate(l);
    expect(code(() => limitsIdentity(l))).toBe('limits_invalid');
  });

  it('accepts nothing the run frame codec refuses, and both take the same edges', () => {
    const frame = (l: ObservationLimits) =>
      JSON.stringify({
        kind: CHILD_RUN_KIND,
        spec: {},
        image: `sha256:${'a'.repeat(64)}`,
        names: { cli: 'cli-one', helpers: [] },
        leaseEnv: {},
        leaseSeal: [],
        leaseSealRead: null,
        limits: { timeoutMs: l.timeoutMs, maxRawBytes: l.maxRawBytes },
        resources: {
          labels: {},
          wrappers: { volume: 'v1', workerPath: '/w', sandboxPath: '/s' },
          npmCacheVolume: 'n1',
          networks: {},
          caps: l.caps,
          tmpfsBytes: l.tmpfsBytes,
          owned: { volumes: [], networks: [], bindRoots: [] },
        },
      });
    const accepted = (l: ObservationLimits): boolean => code(() => limitsIdentity(l)) === undefined;
    const edges: Array<(l: ObservationLimits) => void> = [
      () => undefined,
      (l) => void (l.timeoutMs = 1),
      (l) => void (l.timeoutMs = 86_400_000),
      (l) => void (l.timeoutMs = 86_400_001),
      (l) => void (l.timeoutMs = 1.5),
      (l) => void (l.maxRawBytes = 1),
      (l) => void (l.maxRawBytes = 268_435_456),
      (l) => void (l.maxRawBytes = 268_435_457),
      (l) => void (l.caps.cpus = 0.5),
      (l) => void (l.caps.cpus = 1024),
      (l) => void (l.caps.cpus = 1025),
      (l) => void (l.caps.memoryMb = 1),
      (l) => void (l.caps.memoryMb = 1.5),
      (l) => void (l.caps.pidsLimit = 1.5),
      (l) => void (l.tmpfsBytes = 1),
      (l) => void (l.tmpfsBytes = 0.5),
    ];
    let both = 0;
    for (const edge of edges) {
      const l = base();
      edge(l);
      const codec = parseRunFrameLine(frame(l)).ok;
      if (accepted(l)) {
        expect(codec).toBe(true);
        both += 1;
      }
    }
    // the edges the identity takes are many, so the check above cannot pass by refusing everything
    expect(both).toBeGreaterThanOrEqual(9);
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
