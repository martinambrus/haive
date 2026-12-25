import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNNER_SUBPATH_LABEL,
  RUNTIME_ACCESS_JOB_NAMES,
  appRunnerName,
  ddevRunnerName,
} from '@haive/shared';
import type { RunnerContainer } from '../sandbox/runtime-runner-reaper.js';

// A stateful fake docker: the runners that exist, their labels, image and published ports. The
// replacement paths themselves are stubbed; they have their own tests.
interface Runner {
  labels: Record<string, string>;
  image: string;
  bindings: string;
}

const h = vi.hoisted(() => {
  const state = {
    runners: new Map<string, Runner>(),
    access: false,
    task: undefined as Record<string, unknown> | undefined,
    busyStep: undefined as Record<string, unknown> | undefined,
    settled: true,
    boot: null as Record<string, unknown> | null,
    ensureFails: null as Error | null,
    keepsPort: false,
    calls: [] as unknown[][],
    inspects: 0,
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const docker = async (_command: string, args: string[]) => {
    const [verb, ...rest] = args;
    if (verb === 'ps') {
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      return out(state.runners.has(name) ? 'running\n' : '');
    }
    if (verb === 'inspect') {
      state.inspects += 1;
      const name = rest[rest.length - 1]!;
      const runner = state.runners.get(name);
      if (!runner) throw new Error('missing');
      const format = rest[1]!;
      if (format === '{{json .HostConfig.PortBindings}}') return out(`${runner.bindings}\n`);
      const value = format
        .replace(/\{\{index \.Config\.Labels "([^"]+)"\}\}/g, (_m, l) => runner.labels[l] ?? '')
        .replace('{{.Config.Image}}', runner.image);
      return out(`${value}\n`);
    }
    throw new Error(`fake docker: unhandled ${verb}`);
  };
  const bull = {
    added: [] as unknown[][],
    processor: undefined as ((job: never) => Promise<unknown>) | undefined,
  };
  return { state, docker, bull };
});

// The queue and the worker are recorded, not run: no Redis.
vi.mock('bullmq', async (original) => ({
  ...(await original<typeof import('bullmq')>()),
  Queue: class {
    async add(...args: unknown[]) {
      h.bull.added.push(args);
    }
  },
  Worker: class {
    constructor(_name: string, processor: (job: never) => Promise<unknown>) {
      h.bull.processor = processor;
    }
    on() {}
  },
}));
vi.mock('../redis.js', async (original) => ({
  ...(await original<typeof import('../redis.js')>()),
  getBullRedis: () => ({}),
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }) };
});
vi.mock('../sandbox/_browser-access.js', () => ({
  resolveTaskDirectAccess: async () => h.state.access,
}));
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: async () => h.state.task },
      taskSteps: { findFirst: async () => h.state.busyStep },
    },
  }),
}));
vi.mock('../sandbox/runtime-runner-reaper.js', async (original) => ({
  ...(await original<typeof import('../sandbox/runtime-runner-reaper.js')>()),
  runnerSettled: async () => h.state.settled,
}));
vi.mock('../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: async (...args: unknown[]) => {
    h.state.calls.push(['ensureAppRunnerStarted', ...args]);
    if (h.state.ensureFails) throw h.state.ensureFails;
    const runner = h.state.runners.get(appRunnerName(args[0] as string))!;
    if (!h.state.keepsPort) runner.bindings = '{}';
    return { container: appRunnerName(args[0] as string), projectDir: `/repos/${args[1]}` };
  },
}));
vi.mock('../step-engine/steps/workflow/_app-runtime.js', () => ({
  relaunchAppIfDown: async (_ctx: unknown, handle: unknown, app: unknown) => {
    h.state.calls.push(['relaunchAppIfDown', handle, app]);
  },
  ensureDdevWithProgress: async (ctx: { taskId: string }, subpath: string) => {
    h.state.calls.push(['ensureDdevWithProgress', ctx.taskId, subpath]);
    if (h.state.ensureFails) throw h.state.ensureFails;
    const runner = h.state.runners.get(ddevRunnerName(ctx.taskId))!;
    if (!h.state.keepsPort) delete runner.labels['haive.ddev.httpsport'];
    if (!h.state.keepsPort) delete runner.labels['haive.ddev.httpport'];
    return { container: ddevRunnerName(ctx.taskId), projectDir: `/repos/${subpath}` };
  },
}));
vi.mock('../step-engine/steps/workflow/_task-meta.js', () => ({
  loadAppBootOutput: async () => h.state.boot,
}));

import {
  queueRunnerAccessReconciles,
  reconcileRunnerAccess,
  runRunnerAccessJob,
  startRuntimeAccessWorker,
} from './runtime-access-queue.js';

const TASK = '00000000-0000-4000-8000-0000000000c1';
const SUBPATH = 'u1/r1';
const APP = appRunnerName(TASK);
const DDEV = ddevRunnerName(TASK);
const PUBLISHED = JSON.stringify({ '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
const DB_ONLY = JSON.stringify({ '42001/tcp': [{ HostIp: '127.0.0.1', HostPort: '42001' }] });
const BOOT = {
  booted: true,
  skipped: false,
  containerized: true,
  runtimeContainer: APP,
  port: 3000,
  bootCommand: 'npm run dev',
  installCommand: 'npm ci',
};

const listed = (taskId: string | null = TASK, running = true): RunnerContainer => ({
  id: 'c1',
  taskId,
  running,
  startedAtMs: 0,
});

const appRunner = (bindings = PUBLISHED) =>
  h.state.runners.set(APP, {
    labels: { [RUNNER_SUBPATH_LABEL]: SUBPATH },
    image: 'env:1',
    bindings,
  });
const ddevRunner = (ports = true) =>
  h.state.runners.set(DDEV, {
    labels: {
      [RUNNER_SUBPATH_LABEL]: SUBPATH,
      ...(ports
        ? { 'haive.ddev.httpsport': '41001', 'haive.ddev.httpport': '41002' }
        : { 'haive.ddev.dbport': '42001' }),
    },
    image: 'ddev:1',
    bindings: DB_ONLY,
  });

beforeEach(() => {
  h.state.runners.clear();
  h.state.access = false;
  h.state.task = { repositoryId: null, status: 'waiting_user' };
  h.state.busyStep = undefined;
  h.state.settled = true;
  h.state.boot = BOOT;
  h.state.ensureFails = null;
  h.state.keepsPort = false;
  h.state.calls = [];
  h.state.inspects = 0;
  h.bull.added = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('queueRunnerAccessReconciles', () => {
  const queued = async (runners: RunnerContainer[] = [listed()]) => {
    const enqueue = vi.fn(async () => {});
    await queueRunnerAccessReconciles(runners, enqueue);
    return enqueue.mock.calls;
  };

  it('queues a task whose app runner publishes while access is off', async () => {
    appRunner();
    await expect(queued()).resolves.toEqual([[TASK]]);
  });

  it('queues a task whose DDEV runner publishes its router ports', async () => {
    ddevRunner();
    await expect(queued()).resolves.toEqual([[TASK]]);
  });

  // The database port belongs to the database access switch, not to this one.
  it('leaves a DDEV runner that publishes only its database port', async () => {
    ddevRunner(false);
    await expect(queued()).resolves.toEqual([]);
  });

  it('leaves a runner that publishes nothing, and a task with no runner', async () => {
    appRunner('{}');
    await expect(queued()).resolves.toEqual([]);
    h.state.runners.clear();
    await expect(queued()).resolves.toEqual([]);
  });

  it('asks docker nothing while the task may publish', async () => {
    appRunner();
    h.state.access = true;

    await expect(queued()).resolves.toEqual([]);

    expect(h.state.inspects).toBe(0);
  });

  it('skips stopped containers and ones with no task, and asks once per task', async () => {
    appRunner();
    ddevRunner();
    await expect(queued([listed(null), listed(TASK, false)])).resolves.toEqual([]);
    await expect(queued([listed(), listed()])).resolves.toEqual([[TASK]]);
  });
});

describe('reconcileRunnerAccess', () => {
  const calls = () => h.state.calls.map(([name]) => name);

  it('replaces an idle app runner as it was, and boots its recorded app again', async () => {
    appRunner();

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([
      ['ensureAppRunnerStarted', TASK, SUBPATH, 'env:1', 3000],
      [
        'relaunchAppIfDown',
        { container: APP, projectDir: `/repos/${SUBPATH}` },
        { port: 3000, bootCommand: 'npm run dev', installCommand: 'npm ci' },
      ],
    ]);
  });

  it('replaces a runner no boot was recorded for, taking the port from its bindings', async () => {
    appRunner();
    h.state.boot = null;

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([['ensureAppRunnerStarted', TASK, SUBPATH, 'env:1', 3000]]);
  });

  it('replaces an idle DDEV runner through the DDEV ensure, which saves the database first', async () => {
    ddevRunner();

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
  });

  it.each([
    ['a step is running or waiting on a CLI', () => (h.state.busyStep = { id: 's1' })],
    ['a CLI run or an exec is using the runner', () => (h.state.settled = false)],
  ])('leaves a runner while %s', async (_why, arrange) => {
    appRunner();
    arrange();

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');

    expect(calls()).toEqual([]);
  });

  it.each([
    ['access is on again', () => (h.state.access = true), 'allowed'],
    ['the task ended', () => (h.state.task = { status: 'cancelled' }), 'nothing'],
    ['the task is gone', () => (h.state.task = undefined), 'nothing'],
    ['nothing is published any more', () => appRunner('{}'), 'nothing'],
  ])('does nothing when %s', async (_why, arrange, outcome) => {
    appRunner();
    arrange();

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe(outcome);

    expect(calls()).toEqual([]);
  });

  it('fails when the replacement still publishes', async () => {
    appRunner();
    h.state.keepsPort = true;

    await expect(reconcileRunnerAccess(TASK)).rejects.toThrow(/still publishes/);
  });
});

describe('the worker side of the queue', () => {
  const task = (name: string, data: Record<string, unknown> = {}) =>
    h.bull.processor!({ name, data } as never);
  const RECONCILE = [
    RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK,
    { taskId: TASK },
    { jobId: `access-${TASK}`, removeOnComplete: true, removeOnFail: true },
  ];

  it('queues one job per task under its own id, freed once it has run', async () => {
    appRunner();

    await queueRunnerAccessReconciles([listed()]);

    expect(h.bull.added).toEqual([RECONCILE]);
  });

  it('sweeps the listed runners, runs a task job and refuses anything else', async () => {
    appRunner();
    startRuntimeAccessWorker(async () => [listed()]);

    await task(RUNTIME_ACCESS_JOB_NAMES.SWEEP);
    expect(h.bull.added).toEqual([RECONCILE]);
    await expect(task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK })).resolves.toBe(
      'replaced',
    );
    await expect(task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK)).rejects.toThrow(
      'Unknown runtime-access job',
    );
  });
});

describe('a replacement that failed', () => {
  it('waits before it is tried again, since a DDEV one dumps the database first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    appRunner();
    h.state.ensureFails = new Error('database snapshot failed');
    const enqueue = vi.fn(async () => {});

    await expect(runRunnerAccessJob(TASK)).rejects.toThrow('database snapshot failed');
    await queueRunnerAccessReconciles([listed()], enqueue);
    expect(enqueue).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10 * 60_000 + 1);
    await queueRunnerAccessReconciles([listed()], enqueue);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(TASK);
  });

  it('is forgotten once a later one succeeds', async () => {
    appRunner();
    h.state.ensureFails = new Error('daemon busy');
    await expect(runRunnerAccessJob(TASK)).rejects.toThrow('daemon busy');
    h.state.ensureFails = null;

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
    appRunner();
    const enqueue = vi.fn(async () => {});
    await queueRunnerAccessReconciles([listed()], enqueue);

    expect(enqueue).toHaveBeenCalledExactlyOnceWith(TASK);
  });
});
