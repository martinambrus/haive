import { expect, vi } from 'vitest';
import { logger } from '@haive/shared/logger';

/** The resolver normally stores the error without logging it. Exercise Pino on the
 * actual error so that a missing log marker cannot pass through an empty log. */
export function expectPrivateWorktreeError(error: unknown, detail = 'private git diagnostic') {
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(detail);
  const key = Object.getOwnPropertySymbols(logger).find(
    (key) => key.description === 'pino.stream',
  )!;
  const stream = (logger as unknown as Record<symbol, { write(line: string): void }>)[key]!;
  const write = vi.spyOn(stream, 'write').mockImplementation(() => {});
  try {
    logger.child({}, { level: 'error' }).error({ err: error }, 'worktree setup failed');
    expect(write).toHaveBeenCalledOnce();
    const line = write.mock.calls[0]![0];
    expect(line).not.toContain(detail);
    expect(JSON.parse(line).err.type).toBe((error as Error).constructor.name);
  } finally {
    write.mockRestore();
  }
}
