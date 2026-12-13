import { describe, expect, it } from 'vitest';
import {
  createCliProviderRequestSchema,
  updateCliProviderRequestSchema,
} from '../src/schemas/cli-providers.js';
describe('provider auto-compact validation', () => {
  const base = { name: 'claude-code', label: 'Claude', authMode: 'subscription' };
  for (const schema of [createCliProviderRequestSchema, updateCliProviderRequestSchema]) {
    it.each([99999, 100000.5, 10000001, '500000'])('rejects invalid %s', (autoCompactWindow) => {
      expect(schema.safeParse({ ...base, autoCompactWindow }).success).toBe(false);
    });
    it.each([null, 100000, 10000000])('preserves %s', (autoCompactWindow) => {
      expect(schema.parse({ ...base, autoCompactWindow })).toHaveProperty(
        'autoCompactWindow',
        autoCompactWindow,
      );
    });
    it('does not add a default', () =>
      expect(schema.parse(base)).not.toHaveProperty('autoCompactWindow'));
  }
});
