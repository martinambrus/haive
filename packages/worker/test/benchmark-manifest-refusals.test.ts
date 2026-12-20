import { afterEach, describe, expect, it, vi } from 'vitest';
import { openFileNoFollow } from '@haive/shared/fs-safe';
import { readObject } from '../src/benchmark/manifest-inputs.js';

vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  openFileNoFollow: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());

describe('frozen file refusal diagnostics', () => {
  it.each([
    ['missing', 'Missing frozen file'],
    ['linked', 'Linked frozen file'],
    ['oversize', 'Frozen file oversize limit'],
    ['short', 'Short frozen file read'],
    ['moving', 'Moving source tree'],
  ])('identifies %s without echoing the file or its contents', async (cause, message) => {
    const before = {
      nlink: cause === 'linked' ? 2 : 1,
      size: 2,
      mtimeMs: 1,
      ctimeMs: 1,
      mode: 0o644,
    };
    const close = vi.fn(async () => undefined);
    const stat = vi
      .fn()
      .mockResolvedValueOnce(before)
      .mockResolvedValue({
        ...before,
        mtimeMs: cause === 'moving' ? 2 : 1,
      });
    const read = vi.fn(async () => ({ bytesRead: cause === 'short' ? 0 : 2 }));
    vi.mocked(openFileNoFollow).mockResolvedValue(
      (cause === 'missing' ? null : { stat, read, close }) as never,
    );
    await expect(
      readObject('/synthetic-anchor', 'canary.txt', cause === 'oversize' ? 1 : 2),
    ).rejects.toThrowError(new Error(message));
    expect(close).toHaveBeenCalledTimes(cause === 'missing' ? 0 : 1);
    if (['linked', 'oversize'].includes(cause)) expect(read).not.toHaveBeenCalled();
  });
});
