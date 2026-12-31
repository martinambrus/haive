import { randomBytes } from 'node:crypto';
import { safeErrorMessage, serializeError } from '@haive/shared/logger';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gitCommitStaged, gitStageScopedPaths } from '../src/repo/git-commit.js';
import { gitRun } from '../src/repo/git-exec.js';

vi.mock('../src/repo/git-exec.js', () => ({ gitRun: vi.fn() }));
// A state read that fails asks whether this is a checkout at all; the fake one is.
vi.mock('../src/repo/git-workspace.js', () => ({ gitWorkspaceStatus: async () => 'ok' }));
const codes = [128, 2, -1, 124];
const failure = (code: number) => ({ code, stdout: '', stderr: 'opaque diagnostic' });
beforeEach(() => {
  vi.mocked(gitRun).mockReset();
});

function expectNoWrite() {
  expect(
    vi.mocked(gitRun).mock.calls.some(([, args]) => ['add', 'commit'].includes(args[0]!)),
  ).toBe(false);
}

describe('commit read decisions with a fake git seam', () => {
  it.each([1, ...codes])('rejects a missing-root tracked read with exit %i', async (code) => {
    vi.mocked(gitRun).mockResolvedValue(failure(code));
    await expect(gitStageScopedPaths('/unit/repo', ['present'], ['absent'])).rejects.toThrow(
      'git tracked paths read failed: opaque diagnostic',
    );
    expectNoWrite();
  });

  it.each(codes)('rejects a missing-root staged read with exit %i', async (code) => {
    vi.mocked(gitRun)
      .mockResolvedValueOnce({ code: 0, stdout: '', stderr: '' })
      .mockResolvedValueOnce(failure(code));
    await expect(gitStageScopedPaths('/unit/repo', ['present'], ['absent'])).rejects.toThrow(
      'git staged read failed: opaque diagnostic',
    );
    expectNoWrite();
  });

  it.each(codes)('rejects a staged read with exit %i', async (code) => {
    vi.mocked(gitRun).mockResolvedValue(failure(code));
    await expect(gitCommitStaged('/unit/repo', 'commit')).rejects.toThrow(
      'git staged read failed: opaque diagnostic',
    );
    expectNoWrite();
  });

  describe.each(['whole index', 'scoped changes'] as const)('%s', (scope) => {
    it.each(codes)('rejects a merge read with exit %i', async (code) => {
      const paths = scope === 'scoped changes' ? ['owned'] : undefined;
      vi.mocked(gitRun)
        .mockResolvedValueOnce({ code: paths ? 1 : 0, stdout: '', stderr: '' })
        .mockResolvedValueOnce(failure(code));
      await expect(gitCommitStaged('/unit/repo', 'commit', undefined, paths)).rejects.toThrow(
        'git merge read failed: git rev-parse --git-path MERGE_HEAD failed in /unit/repo: opaque diagnostic',
      );
      expectNoWrite();
    });
  });
});

it.each(['add', 'commit'])('keeps git %s output for the step and out of logs', async (command) => {
  const marker = randomBytes(16).toString('hex');
  vi.mocked(gitRun).mockImplementation(async (_, args) => {
    if (args[0] === command) return { code: 128, stdout: marker, stderr: '' };
    return { code: args[0] === 'diff' ? 1 : 0, stdout: '', stderr: '' };
  });
  const attempt =
    command === 'add'
      ? gitStageScopedPaths('/unit/repo', ['present'], [])
      : gitCommitStaged('/unit/repo', 'commit');
  const error = await attempt.catch((err: unknown) => err);
  expect(safeErrorMessage(error)).toBe(`git ${command} failed: ${marker}`);
  expect(serializeError(error)).toEqual({ type: 'ToolOutputError', code: 'tool_failed' });
});
