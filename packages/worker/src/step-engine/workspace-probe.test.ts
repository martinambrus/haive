import { it, expect, vi } from 'vitest';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { hasWorkspaceEntry } from './workspace-probe.js';
vi.mock('@haive/shared/fs-safe', () => ({ lstatNoFollow: vi.fn() }));
it.each(['EIO', 'EACCES', 'EMFILE', 'ENFILE'])(
  'strict probe propagates %s while default stays lenient',
  async (code) => {
    const error = Object.assign(new Error('probe'), { code });
    vi.mocked(lstatNoFollow).mockImplementation(async (_a, _r, opts) => {
      if (opts?.strict) throw error;
      return null;
    });
    await expect(hasWorkspaceEntry('/tmp', 'kb', { strict: true } as never)).rejects.toBe(error);
    await expect(hasWorkspaceEntry('/tmp', 'kb')).resolves.toBe(false);
  },
);
