import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  exec: vi.fn(),
  spawn: vi.fn(),
  acquire: vi.fn(),
  task: null as { status: string } | null,
}));
vi.mock('./checkout-identity.js', async (original) => {
  const actual = await original<typeof import('./checkout-identity.js')>();
  return {
    ...actual,
    checkoutIdentity: async () => '1:2',
    runnerCheckoutMatches: async () => true,
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.exec }),
    spawn: h.spawn,
  };
});
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
}));
vi.mock('@haive/shared/fs-safe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/fs-safe')>()),
  lstatNoFollow: vi.fn(async () => null),
}));
vi.mock('../repo/worktree-permissions.js', () => ({
  ensureSandboxWritableTree: vi.fn(async () => {}),
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: async () => h.task },
      taskSteps: { findFirst: async () => undefined },
      taskDatabaseStates: { findFirst: async () => null },
    },
  }),
}));
vi.mock('./runtime-admission.js', () => ({ acquireRuntimeSlot: h.acquire }));
vi.mock('./runtime-caps.js', () => ({
  resolveRunnerCaps: async () => null,
  buildResourceLimitArgs: vi.fn(),
}));
// The task now asks for direct access the running runner does not have, so it is replaced.
vi.mock('./_browser-access.js', () => ({ resolveTaskDirectAccess: async () => true }));
vi.mock('./docker-runner.js', () => ({ buildMountArgs: () => [] }));

import { configService, RUNNER_SUBPATH_LABEL } from '@haive/shared';
import { withDdevProgress } from '../step-engine/steps/workflow/_app-runtime.js';
import { ensureDdevStarted } from './ddev-runner.js';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from './runner-mounts.js';

const task = 'progress-fixture';
const subpath = 'user/repo';
const reached = new Error('replacement creation reached');

beforeEach(() => {
  h.task = null;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  let present = 'running';
  h.exec.mockImplementation(async (_bin: string, args: string[]) => {
    let stdout = '';
    if (args[0] === 'ps') stdout = present;
    else if (args[0] === 'inspect') {
      if (args.at(-2)?.includes(RUNNER_SUBPATH_LABEL)) stdout = subpath;
      else if (args.at(-2)?.includes(RUNNER_MOUNTS_LABEL)) stdout = RUNNER_MOUNTS_VERSION;
      else if (args.at(-2) === '{{.Id}}') stdout = 'runner-id';
      else stdout = '<no value>,<no value>';
    } else if (args[0] === 'exec') {
      const command = args.at(-1) ?? '';
      if (command === 'info' || command.includes('docker info')) stdout = 'up';
      else if (command.includes('ddev describe -j'))
        stdout = JSON.stringify({
          raw: { status: 'running', primary_url: 'https://fixture.ddev.site' },
        });
    } else if (args[0] === 'rm') present = '';
    else if (args[0] === 'run') throw reached;
    return { stdout, stderr: '' };
  });
  h.spawn.mockImplementation(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('Creating database snapshot...\n'));
      vi.advanceTimersByTime(2500);
      child.stdout.emit(
        'data',
        Buffer.from(`HAIVE_ACCESS_SNAPSHOT={"next":"haive-access-${task}-0","previous":null}\n`),
      );
      child.emit('close', 0);
    });
    return child;
  });
  h.acquire.mockImplementation(async (...args: unknown[]) => {
    (args[2] as (busy: number, budget: number) => void)(1, 2);
    vi.advanceTimersByTime(2500);
    return () => {};
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('keeps the saving and recreating phases in the status while DDEV output arrives', async () => {
  const statuses: string[] = [];
  await expect(
    withDdevProgress(
      { emitProgress: async (m) => void statuses.push(m) },
      'Booting',
      (onLine, onPhase) => ensureDdevStarted(task, subpath, { onProgress: onLine, onPhase }),
    ),
  ).rejects.toBe(reached);
  expect(statuses).toContainEqual(
    expect.stringMatching(/^Saving the database.* \d+s — Creating database snapshot/),
  );
  expect(statuses).toContainEqual(
    expect.stringMatching(/^Recreating DDEV.* \d+s — waiting for a free runtime slot/),
  );
});

// Cleanup prunes an ended task's snapshots, so none may be written for it, and the runner that
// holds its database is left in place.
it.each(['completed', 'cancelled'])(
  'writes no snapshot and keeps the runner for a %s task',
  async (status) => {
    h.task = { status };
    await expect(ensureDdevStarted(task, subpath)).resolves.toMatchObject({
      projectDir: `/repos/${subpath}`,
    });
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.exec.mock.calls.map(([, args]) => (args as string[])[0])).not.toContain('rm');
  },
);

it('still saves the database of a failed task before replacing its runner', async () => {
  h.task = { status: 'failed' };
  await expect(ensureDdevStarted(task, subpath)).rejects.toBe(reached);
  expect(h.spawn).toHaveBeenCalledTimes(1);
});
