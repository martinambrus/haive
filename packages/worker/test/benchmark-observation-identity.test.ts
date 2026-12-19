import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BENCH_OWNER,
  SCOPES_DIR,
  observationIdentity,
} from '../src/benchmark/observation-identity.js';
import { resolveIdentity } from '../src/benchmark/resource-owner.js';

describe('observationIdentity', () => {
  it('pins the shared constants', () => {
    expect(BENCH_OWNER).toBe('bench');
    expect(SCOPES_DIR).toBe('scopes');
  });
  it('is the bench-owned resolved identity', () => {
    const experiment = randomUUID();
    const observation = randomUUID();
    expect(observationIdentity({ experiment, observation }, 'live_a')).toEqual(
      resolveIdentity({ owner: 'bench', experiment, observation }, 'live_a'),
    );
  });
});
