import { afterEach, expect, it, vi } from 'vitest';
import * as executor from './dag-executor.js';
import * as git from '../repo/git-exec.js';
import * as host from './step-host-services.js';

afterEach(() => vi.restoreAllMocks());

it('pins production DAG receipt bounds', () => {
  expect(executor.LANDED_ISSUE_LIMITS).toEqual({
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    maxMerges: 1000,
  });
  expect(host.DAG_MERGE_METADATA_MAX_BYTES).toBe(1024 * 1024);
});

it.each(['timeoutMs', 'maxBytes', 'maxMerges'] as const)(
  'refuses at an injected small %s bound',
  async (bound) => {
    const tip = 'a'.repeat(40),
      base = 'b'.repeat(40),
      merge = 'c'.repeat(40);
    const run = vi.spyOn(git, 'gitRun').mockImplementation(async (_dir, args, _env, io) => {
      if (io?.timeout === 1) return { code: 124, stdout: '', stderr: '' };
      if (io?.maxBuffer === 1)
        return { code: 1, stdout: '', stderr: '', noExit: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' };
      if (args[0] === 'rev-parse') return { code: 0, stdout: tip, stderr: '' };
      // The match is second; a one-merge search cannot reach it.
      const lines = [`${'d'.repeat(40)} ${base} ${'e'.repeat(40)}`, `${merge} ${base} ${tip}`];
      const count = Number(args.find((a) => a.startsWith('--max-count='))?.split('=')[1]);
      return { code: 0, stdout: lines.slice(0, count).join('\n'), stderr: '' };
    });
    await expect(
      executor.landedIssueHead('/fixture', 'issue', 'ISSUE', { [bound]: 1 }),
    ).rejects.toThrow('Could not prove landed DAG issue ISSUE');
    if (bound === 'maxMerges') expect(run.mock.calls[1]?.[1]).toContain('--max-count=1');
    else
      expect(run.mock.calls[0]?.[3]).toMatchObject(
        bound === 'timeoutMs' ? { timeout: 1 } : { maxBuffer: 1 },
      );
    await expect(executor.landedIssueHead('/fixture', 'issue', 'ISSUE')).resolves.toBe(merge);
  },
);
