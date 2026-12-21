import { expect, it } from 'vitest';
import { gradeHeadIdentity } from '@haive/module-benchmarks/report';
import { headIdentity } from '../src/benchmark/replay-head.js';

it('replay uses the shared grade-head identity function', () => {
  expect(headIdentity).toBe(gradeHeadIdentity);
  expect(headIdentity(null)).toBeNull();
  expect(headIdentity({ graderVersion: 'g', keyHash: 'key', replayIdentity: 'replay' })).toBe(
    'g\0key\0replay',
  );
});
