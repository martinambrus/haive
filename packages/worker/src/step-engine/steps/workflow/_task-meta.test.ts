import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasWorkspaceEntry } from '../../workspace-probe.js';
import { hasDdevConfig, loadDeclaredVerifyCommands } from './_task-meta.js';

vi.mock('../../workspace-probe.js', () => ({ hasWorkspaceEntry: vi.fn() }));

describe('hasDdevConfig', () => {
  beforeEach(() => {
    vi.mocked(hasWorkspaceEntry).mockReset();
  });

  it('returns false without probing when no workspace was resolved', async () => {
    expect(await hasDdevConfig(null)).toBe(false);
    expect(hasWorkspaceEntry).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'returns config presence (%s) in the resolved workspace',
    async (present) => {
      vi.mocked(hasWorkspaceEntry).mockResolvedValue(present);
      expect(
        await hasDdevConfig({ workspace: '/repo/.haive/worktrees/task', repoSubpath: 'u/r/task' }),
      ).toBe(present);
      expect(hasWorkspaceEntry).toHaveBeenCalledExactlyOnceWith(
        '/repo/.haive/worktrees/task',
        '.ddev/config.yaml',
      );
    },
  );

  it('leaves probe failures to the caller', async () => {
    const error = new Error('probe unavailable');
    vi.mocked(hasWorkspaceEntry).mockRejectedValue(error);
    await expect(hasDdevConfig({ workspace: '/repo', repoSubpath: 'u/r' })).rejects.toBe(error);
  });
});

const dbWith = (task: unknown, repo: unknown) =>
  ({
    query: {
      tasks: { findFirst: vi.fn(async () => task) },
      repositories: { findFirst: vi.fn(async () => repo) },
    },
  }) as never;
const log = () => ({ warn: vi.fn() });

describe('loadDeclaredVerifyCommands', () => {
  it('returns the stored commands, trimmed by the shared schema', async () => {
    const out = await loadDeclaredVerifyCommands(
      dbWith({ repositoryId: 'r' }, { verifyCommands: { test: ' make test ', lint: null } }),
      't',
      log() as never,
    );
    expect(out).toEqual({ test: 'make test', lint: null });
  });

  it('returns null for a task without a repository or a repository without commands', async () => {
    expect(await loadDeclaredVerifyCommands(dbWith({}, null), 't', log() as never)).toBeNull();
    expect(
      await loadDeclaredVerifyCommands(
        dbWith({ repositoryId: 'r' }, { verifyCommands: null }),
        't',
        log() as never,
      ),
    ).toBeNull();
  });

  it('treats an invalid stored value as absent and logs a warning', async () => {
    const l = log();
    const out = await loadDeclaredVerifyCommands(
      dbWith({ repositoryId: 'r' }, { verifyCommands: { test: 'a\nb', extra: 1 } }),
      't',
      l as never,
    );
    expect(out).toBeNull();
    expect(l.warn).toHaveBeenCalledTimes(1);
  });
});
