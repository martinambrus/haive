import { afterEach, describe, expect, it, vi } from 'vitest';
import * as inventory from './_credential-scan.js';
import { scanAgentConfigReport } from './_agent-config-report.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('agent config report inventory failures', () => {
  it('C3 marks deadline exhaustion partial using an injectable deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* (_root, _check, signal) {
      yield 'AGENTS.md';
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    });
    const scan = scanAgentConfigReport('/unused', undefined, { limits: { timeoutMs: 7 } });
    await vi.advanceTimersByTimeAsync(7);
    const report = await scan;
    expect(report.entries).toHaveLength(1);
    expect(report.partial).toBe(true);
    expect(report.notes.some((n) => n.reason === 'inventory-limited')).toBe(true);
  });

  it('C3 handles path bytes, invalid names and unavailable Git without calling them empty success', async () => {
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(
      async function* (_root, _check, _signal, takeBytes) {
        yield 'AGENTS.md';
        if (!takeBytes(8)) return;
        yield null;
      },
    );
    const limited = await scanAgentConfigReport('/unused', undefined, {
      limits: { maxPathBytes: 2 },
    });
    expect(limited.partial).toBe(true);
    expect(limited.entries).toHaveLength(1);
    const invalid = await scanAgentConfigReport('/unused');
    expect(invalid.partial).toBe(true);
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
      throw new Error('raw error must never appear');
    });
    const unavailable = await scanAgentConfigReport('/unused');
    expect(unavailable.notes[0]?.reason).toBe('inventory-unavailable');
    expect(JSON.stringify(unavailable)).not.toContain('raw error');
  });

  it('preserves task cancellation', async () => {
    vi.spyOn(inventory, 'trackedPaths').mockImplementation(async function* () {
      yield 'AGENTS.md';
    });
    const cancelled = new Error('task cancelled');
    const checkCancelled = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw cancelled;
      });
    await expect(scanAgentConfigReport('/unused', undefined, { checkCancelled })).rejects.toBe(
      cancelled,
    );
  });
});
