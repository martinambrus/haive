import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureShellContainer } from '../src/terminal/terminal-container.js';
import { TerminalSessionManager } from '../src/terminal/terminal-session-manager.js';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { WORKER_REPO_STORAGE_ROOT } from '../src/repo/worktree-git-boundary.js';

vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  lstatNoFollow: vi.fn(),
}));
vi.mock('../src/queues/cli-exec-queue.js', () => ({
  resolveRepoMount: vi.fn(async () => ({ source: 'repos', subpath: 'owner/repo' })),
  resolveTaskRepoMount: vi.fn(async () => ({ source: 'repos', subpath: 'owner/repo' })),
  resolveTaskSandboxWorkdir: vi.fn(async () => '/haive/workdir'),
}));
vi.mock('../src/queues/cli-exec/gitfile-mask.js', () => ({
  lookupInRepoMount: vi.fn(async () => ({ entry: null })),
  repoGitDataBoundary: vi.fn(async () => ({ mounts: [], masks: [] })),
}));
vi.mock('../src/queues/cli-exec/worktrees-boundary.js', () => ({
  worktreesBoundary: async () => [],
}));
vi.mock('../src/terminal/terminal-container.js', () => ({
  ensureShellContainer: vi.fn(),
}));

const STOP = new Error('stop after capturing shell configuration');

describe('terminal git MCP at the mounted repository root', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ensureShellContainer).mockRejectedValue(STOP);
  });

  for (const scope of ['task', 'repo'] as const) {
    it.each(['missing', 'directory', 'file', 'symlink'] as const)(
      `${scope} terminal: .git is %s`,
      async (kind) => {
        vi.mocked(lstatNoFollow).mockResolvedValue(kind === 'missing' ? null : ({ kind } as never));
        const db = {
          query: {
            tasks: {
              findFirst: async () => ({
                userId: 'owner',
                repositoryId: 'repo',
                type: 'onboarding',
                status: 'running',
              }),
            },
            repositories: { findFirst: async () => ({ localPath: null, storagePath: null }) },
          },
        };
        const manager = new TerminalSessionManager({
          db: db as never,
          redis: {} as never,
          subscriberRedis: {} as never,
          docker: {} as never,
        });
        const inner = manager as unknown as {
          resolveProviderShellEnv: () => Promise<object>;
          openSessionInner: (...args: unknown[]) => Promise<unknown>;
        };
        inner.resolveProviderShellEnv = async () => ({});
        await expect(
          inner.openSessionInner(
            { scope, userId: 'owner', taskId: 'task', repositoryId: 'repo', cliProviderId: 'cli' },
            'repo',
            async () => {},
          ),
        ).rejects.toBe(STOP);
        const servers = vi.mocked(ensureShellContainer).mock.calls[0]![0].mcpServers!;
        expect(servers.some((server) => server.name === 'git')).toBe(kind === 'directory');
        expect(servers.some((server) => server.name === 'filesystem')).toBe(true);
        // A server's env is where its token would ride, and the shell's user reads the config.
        expect(servers.filter((server) => server.env !== undefined)).toEqual([]);
        expect(lstatNoFollow).toHaveBeenCalledWith(
          `${WORKER_REPO_STORAGE_ROOT}/owner/repo`,
          '.git',
        );
      },
    );
  }
});
