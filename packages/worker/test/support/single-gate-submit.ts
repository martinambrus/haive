import { vi } from 'vitest';

// These single-submit fixtures have no persisted step. The replay tests use actual receipts.
vi.mock('../../src/step-engine/apply-receipt.js', () => ({
  withReceipt: async () => null,
  beginApplyEffect: async () => ({ fresh: true, receipt: { id: 'single-submit' } }),
  finishApplyEffect: async () => {},
}));
