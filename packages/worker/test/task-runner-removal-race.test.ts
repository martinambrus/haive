import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { APP_RUNNER_LABEL, IDE_RUNNER_LABEL } from '@haive/shared';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  docker: vi.fn(),
  cleanup: vi.fn(),
  volume: vi.fn(),
  owner: vi.fn(),
}));
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }),
  };
});
vi.mock('../src/db.js', () => ({
  getDb: () => ({ query: { tasks: { findFirst: h.owner } } }),
}));
vi.mock('../src/repo/database-restore.js', async (original) => ({
  ...(await original<typeof import('../src/repo/database-restore.js')>()),
  pendingDatabaseRestore: async () => null,
}));
vi.mock('../src/sandbox/runtime-runner-ownership.js', () => ({ listOwnedTaskRunnerIds: h.list }));
vi.mock('../src/sandbox/runtime-runner-removal.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/runtime-runner-removal.js')>()),
  cleanupAbsentRunner: h.cleanup,
}));
vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: { volumeRemove: h.volume, volumeExists: async () => false },
}));
import { killTaskDdevRunners } from '../src/sandbox/ddev-runner.js';
import { killTaskAppRunners } from '../src/sandbox/app-runner.js';
import { killTaskIdeContainers } from '../src/sandbox/ide-runner.js';
import { RunnerProbeError } from '../src/sandbox/runner-probe.js';

const task = '12345678-9abc-4000-8000-000000000001';
const db = {} as Database;
beforeEach(() => {
  vi.resetAllMocks();
  h.cleanup.mockResolvedValue(true);
  h.volume.mockResolvedValue({ ok: true });
});
describe.each([
  { name: 'DDEV', label: 'haive.ddev', run: () => killTaskDdevRunners(task), probe: false },
  { name: 'app', label: APP_RUNNER_LABEL, run: () => killTaskAppRunners(task), probe: false },
  {
    name: 'editor',
    label: IDE_RUNNER_LABEL,
    run: () => killTaskIdeContainers(task, db, { requireRemoval: true }),
    probe: true,
  },
])('$name concurrent removal', ({ label, run, probe }) => {
  it('keeps a failed removal when a proven legacy runner remains and ownership lookup fails', async () => {
    const { listOwnedTaskRunnerIds } = await vi.importActual<
      typeof import('../src/sandbox/runtime-runner-ownership.js')
    >('../src/sandbox/runtime-runner-ownership.js');
    h.list.mockImplementation(listOwnedTaskRunnerIds);
    h.owner
      .mockResolvedValueOnce({ id: task })
      .mockRejectedValue(new Error('database unavailable'));
    const failure = Object.assign(new Error('removal failed'), { code: 1 });
    h.docker.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'ps') return { stdout: 'legacy\t\n', stderr: '' };
      if (args[0] === 'rm') throw failure;
      throw new Error('unexpected Docker command');
    });

    const result = await run().catch((err: unknown) => err);
    if (probe) {
      expect(result).toBeInstanceOf(RunnerProbeError);
      expect(result).toHaveProperty('cause', failure);
      expect(h.volume).not.toHaveBeenCalled();
    } else expect(result).toBe(failure);
    expect(h.docker.mock.calls.filter(([, args]) => args[0] === 'ps')).toHaveLength(2);
    expect(h.owner).toHaveBeenCalledTimes(1);
  });

  it.each(['absent', 'present', 'partial', 'unreadable'])(
    'rechecks the same ownership after rm fails: %s',
    async (state) => {
      const failure = Object.assign(new Error('removal failed'), { code: 1 });
      h.list.mockResolvedValueOnce(['one', 'two']);
      if (state === 'unreadable') h.list.mockRejectedValueOnce(new Error('listing failed'));
      else
        h.list.mockResolvedValueOnce(
          state === 'absent' ? [] : state === 'partial' ? ['two'] : ['one', 'two'],
        );
      h.docker.mockRejectedValueOnce(failure);
      if (state === 'absent') await expect(run()).resolves.toBe(2);
      else {
        const result = await run().catch((err: unknown) => err);
        if (probe) {
          expect(result).toBeInstanceOf(RunnerProbeError);
          expect(result).toHaveProperty('cause', failure);
          expect(h.volume).not.toHaveBeenCalled();
        } else expect(result).toBe(failure);
      }
      expect(h.list.mock.calls).toEqual([
        [label, task],
        [label, task, ['one', 'two']],
      ]);
    },
  );
});
