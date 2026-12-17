import { describe, expect, it } from 'vitest';
import { pollLockBarrier } from './support/benchmark-lock-barrier.js';

describe('benchmark SQL lock barrier deadline', () => {
  it('accepts a lock reached after more than 1000 probes before the deadline', async () => {
    let probes = 0;
    await pollLockBarrier(async () => ++probes === 1001, { now: () => 0, timeoutMs: 100 });
    expect(probes).toBe(1001);
  });
  it('stops at the deadline even before 1000 probes', async () => {
    let probes = 0;
    let clock = 0;
    await expect(
      pollLockBarrier(
        async () => {
          probes++;
          return false;
        },
        {
          now: () => clock++,
          timeoutMs: 3,
        },
      ),
    ).rejects.toThrow('lock barrier');
    expect(probes).toBe(2);
  });
});
