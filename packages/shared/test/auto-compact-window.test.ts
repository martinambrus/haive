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

describe('provider auto-compact percentage validation', () => {
  for (const schema of [createCliProviderRequestSchema, updateCliProviderRequestSchema]) {
    it('preserves percent boundaries, null and omission while rejecting invalid units', () => {
      const base = { name: 'grok', label: 'Grok', authMode: 'subscription' };
      for (const autoCompactPercent of [1, 100, null]) {
        expect(schema.parse({ ...base, autoCompactPercent })).toHaveProperty(
          'autoCompactPercent',
          autoCompactPercent,
        );
      }
      expect(schema.parse(base)).not.toHaveProperty('autoCompactPercent');
      for (const autoCompactPercent of [0, -1, 101, 1.5, '80']) {
        expect(schema.safeParse({ ...base, autoCompactPercent }).success).toBe(false);
      }
    });
  }
});
