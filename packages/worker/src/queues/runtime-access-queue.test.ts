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
    /** A CLI run that started after the replacement began. */
    ranSince: undefined as Record<string, unknown> | undefined,
    /** What happens while a replacement is under way, before its removal. */
    meanwhile: null as null | (() => unknown),
    /** The job's data writes, each with the app runner's bindings as they stood then. */
    updates: [] as unknown[][],
    settled: true,
    boot: null as Record<string, unknown> | null,
    /** What the relaunch was given to ask before it launches. */
    launchStillWanted: undefined as undefined | (() => Promise<boolean>),
    ensureFails: null as Error | null,
    keepsPort: false,
    calls: [] as unknown[][],
    inspects: 0,
    /** Each runner's /proc/net/tcp; a runner not listed only listens. */
    sockets: new Map<string, string>(),
    execError: null as string | null,
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const failed = (stderr: string) => Object.assign(new Error('docker failed'), { stderr });
  const docker = async (_command: string, args: string[]) => {
    const [verb, ...rest] = args;
    if (verb === 'exec') {
      const name = rest[0]!;
      if (!state.runners.has(name)) throw failed(`Error: No such container: ${name}`);
      if (state.execError) throw failed(state.execError);
      return out(state.sockets.get(name) ?? '  sl  local_address rem_address   st\n');
    }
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
      cliInvocations: { findFirst: async () => h.state.ranSince },
    },
  }),
}));
vi.mock('../sandbox/runtime-runner-reaper.js', async (original) => ({
  ...(await original<typeof import('../sandbox/runtime-runner-reaper.js')>()),
  runnerSettled: async () => h.state.settled,
}));
vi.mock('../sandbox/app-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/app-runner.js')>()),
  ensureAppRunnerStarted: async (
    taskId: string,
    subpath: string,
    imageTag: string,
    port: number | undefined,
    opts: { removalGuard?: Guard } = {},
  ) => {
    h.state.calls.push(['ensureAppRunnerStarted', taskId, subpath, imageTag, port]);
    if (h.state.ensureFails) throw h.state.ensureFails;
    const runner = h.state.runners.get(appRunnerName(taskId))!;
    // As the real ensure: a runner publishing for the other setting is removed, then recreated.
    if (runner.bindings !== '{}') {
      await h.state.meanwhile?.();
      await opts.removalGuard!(async () => {
        if (!h.state.keepsPort) runner.bindings = '{}';
      });
    }
    return { container: appRunnerName(taskId), projectDir: `/repos/${subpath}` };
  },
  retireAppRunner: async (taskId: string, removalGuard: Guard) => {
    h.state.calls.push(['retireAppRunner', taskId]);
    await h.state.meanwhile?.();
    return removalGuard(async () => {
      if (!h.state.keepsPort) h.state.runners.delete(appRunnerName(taskId));
    });
  },
}));
vi.mock('../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/ddev-runner.js')>()),
  restoreEmptyDdevDatabase: async (handle: { container: string }, taskId: string) => {
    h.state.calls.push(['restoreEmptyDdevDatabase', handle.container, taskId]);
  },
  retireDdevRunner: async (taskId: string, subpath: string, removalGuard: Guard) => {
    h.state.calls.push(['retireDdevRunner', taskId, subpath]);
    await h.state.meanwhile?.();
    await removalGuard(async () => {
      if (!h.state.keepsPort) h.state.runners.delete(ddevRunnerName(taskId));
    });
  },
}));
vi.mock('../step-engine/steps/workflow/_app-runtime.js', () => ({
  relaunchAppIfDown: async (
    ctx: { launchStillWanted?: () => Promise<boolean> },
    handle: unknown,
    app: unknown,
  ) => {
    h.state.launchStillWanted = ctx.launchStillWanted;
    h.state.calls.push(['relaunchAppIfDown', handle, app]);
  },
  ensureDdevWithProgress: async (
    ctx: { taskId: string },
    subpath: string,
    opts: { removalGuard?: Guard } = {},
  ) => {
    h.state.calls.push(['ensureDdevWithProgress', ctx.taskId, subpath]);
    if (h.state.ensureFails) throw h.state.ensureFails;
    const runner = h.state.runners.get(ddevRunnerName(ctx.taskId))!;
    if (runner.labels['haive.ddev.httpsport']) {
      await h.state.meanwhile?.();
      await opts.removalGuard!(async () => {
        if (h.state.keepsPort) return;
        delete runner.labels['haive.ddev.httpsport'];
        delete runner.labels['haive.ddev.httpport'];
      });
    }
    return { container: ddevRunnerName(ctx.taskId), projectDir: `/repos/${subpath}` };
  },
}));
vi.mock('../step-engine/steps/workflow/_task-meta.js', () => ({
  loadAppBootOutput: async () => h.state.boot,
}));

import {
  busyStepStatuses,
  queueRunnerAccessReconciles,
  reconcileRunnerAccess,
  runRunnerAccessJob,
  startRuntimeAccessWorker,
} from './runtime-access-queue.js';

type Guard = (remove: () => Promise<void>) => Promise<boolean>;

const TASK = '00000000-0000-4000-8000-0000000000c1';
const SUBPATH = 'u1/r1';
const APP = appRunnerName(TASK);
const DDEV = ddevRunnerName(TASK);
const PUBLISHED = JSON.stringify({ '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
const DB_ONLY = JSON.stringify({ '42001/tcp': [{ HostIp: '127.0.0.1', HostPort: '42001' }] });
/** One /proc/net/tcp row. The local address is the runner's side; 0A listens, 01 is established. */
const socket = (port: number, state = '01', address = '0200A8C0') =>
  `   1: ${address}:${port.toString(16).toUpperCase().padStart(4, '0')} 0300A8C0:D2F0 ${state} 0\n`;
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
  h.state.task = { repositoryId: null, status: 'running' };
  h.state.sockets.clear();
  h.state.execError = null;
  h.state.busyStep = undefined;
  h.state.ranSince = undefined;
  h.state.meanwhile = null;
  h.state.updates = [];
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

  // The install takes minutes, and a Stop meanwhile must not be followed by a launch.
  it.each([
    ['runs on', { status: 'running' }, true],
    ['was stopped', { status: 'failed' }, false],
    ['was paused', { status: 'running', pausedAt: new Date(0) }, false],
    ['is gone', undefined, false],
  ])(
    'asks before the launch whether a task that %s still wants it',
    async (_name, task, wanted) => {
      appRunner();
      await reconcileRunnerAccess(TASK);

      h.state.task = task && { repositoryId: null, ...task };

      await expect(h.state.launchStillWanted!()).resolves.toBe(wanted);
    },
  );

  it('replaces the runner of a queued task, whose next step is about to start', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'queued' };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');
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

  it.each([
    ['a step starts', () => (h.state.busyStep = { id: 's1' })],
    ['a CLI run starts and ends', () => (h.state.ranSince = { id: 'c1' })],
    ['an exec starts', () => (h.state.settled = false)],
    ['the task ends', () => (h.state.task = { status: 'cancelled' })],
  ])('keeps the runner when %s while the replacement is under way', async (_why, arrange) => {
    appRunner();
    h.state.meanwhile = arrange;

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.get(APP)!.bindings).toBe(PUBLISHED);
    expect(calls()).toEqual(['ensureAppRunnerStarted']);
  });

  it('fails when the replacement still publishes', async () => {
    appRunner();
    h.state.keepsPort = true;

    await expect(reconcileRunnerAccess(TASK)).rejects.toThrow(/still publishes/);
  });
});

describe('a task no step is about to run on', () => {
  const idle: [string, Record<string, unknown>][] = [
    ['failed', { status: 'failed' }],
    ['parked at a form', { status: 'waiting_user' }],
    ['waiting on a pull request', { status: 'waiting_pr' }],
    ['paused', { status: 'running', pausedAt: new Date(0) }],
    ['budget-held', { status: 'running', budgetParkedAt: new Date(0) }],
    ['dead', { status: 'running', deadAt: new Date(0) }],
  ];

  it.each(idle)('removes the app runner of a %s task and boots nothing', async (_kind, task) => {
    appRunner();
    h.state.task = { repositoryId: null, ...task };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('removed');

    expect(h.state.calls).toEqual([['retireAppRunner', TASK]]);
    expect(h.state.runners.has(APP)).toBe(false);
  });

  // Nothing advances a dead task, so the rows it left running say nothing.
  it('removes a dead task runner whose step rows still read as running', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'running', deadAt: new Date(0) };
    h.state.busyStep = { id: 's1' };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('removed');
  });

  it('removes its DDEV runner through the path that saves the database, and boots nothing', async () => {
    ddevRunner();
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('removed');

    expect(h.state.calls).toEqual([['retireDdevRunner', TASK, SUBPATH]]);
    expect(h.state.runners.has(DDEV)).toBe(false);
  });

  it('keeps the runner a step takes up while it is being removed', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };
    h.state.meanwhile = () => (h.state.busyStep = { id: 's1' });

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.has(APP)).toBe(true);
  });

  it('fails when the removal leaves a port published', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };
    h.state.keepsPort = true;

    await expect(reconcileRunnerAccess(TASK)).rejects.toThrow(/still publishes/);
  });

  // A removal cut off by a restart has nothing to finish, so the job carries no mark for one.
  it('does not mark the job before it removes a runner', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };
    startRuntimeAccessWorker(async () => []);

    await expect(
      h.bull.processor!({
        name: RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK,
        data: { taskId: TASK },
        updateData: async (next: unknown) => void h.state.updates.push([next]),
      } as never),
    ).resolves.toBe('removed');

    expect(h.state.updates).toEqual([]);
  });

  it('boots nothing to finish a replacement cut off before the task was held', async () => {
    appRunner('{}');
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: true })).resolves.toBe('nothing');

    expect(h.state.calls).toEqual([]);
    expect(h.state.runners.has(APP)).toBe(true);
  });

  it('still fills a DDEV database that replacement left empty', async () => {
    ddevRunner(false);
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: true })).resolves.toBe('nothing');

    expect(h.state.calls).toEqual([['restoreEmptyDdevDatabase', DDEV, TASK]]);
  });

  it('removes a runner that replacement never got to', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: true })).resolves.toBe('removed');

    expect(h.state.calls).toEqual([['retireAppRunner', TASK]]);
  });
});

describe('a runner someone is watching or debugging', () => {
  const calls = () => h.state.calls.map(([name]) => name);
  const sessions: [string, number][] = [
    ['watching it through the task browser', 5900],
    ['in Chrome DevTools', 9223],
    ['in a Node debugger', 9229],
    ['debugging a PHP request', 9003],
  ];

  it.each(sessions)('is kept while someone is %s', async (_what, port) => {
    appRunner();
    h.state.sockets.set(APP, socket(port, '0A') + socket(port));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');

    expect(calls()).toEqual([]);
  });

  it.each(['running', 'failed'])('is kept for a %s DDEV task too', async (status) => {
    ddevRunner();
    h.state.task = { repositoryId: null, status };
    h.state.sockets.set(DDEV, socket(5900));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');

    expect(calls()).toEqual([]);
  });

  it('reads the IPv6 sockets too', async () => {
    appRunner();
    h.state.sockets.set(APP, socket(5900, '01', '0000000000000000FFFF00000200A8C0'));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');
  });

  it('takes a port that only listens, or a connection to the app, for nobody', async () => {
    appRunner();
    h.state.sockets.set(APP, socket(5900, '0A') + socket(9229, '06') + socket(3000));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');
  });

  it('is kept when someone connects while the replacement is under way', async () => {
    appRunner();
    h.state.meanwhile = () => h.state.sockets.set(APP, socket(5900));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.get(APP)!.bindings).toBe(PUBLISHED);
  });

  it('is kept when the runner cannot be asked who is connected', async () => {
    appRunner();
    h.state.execError = 'Error response from daemon: context deadline exceeded';

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');

    expect(calls()).toEqual([]);
  });
});

describe('the step statuses that mean a task is using its runners', () => {
  it.each([
    ['live', {}, ['running', 'waiting_cli']],
    // A held task's queued CLI run is not running; the live one is judged on its own row.
    ['paused', { pausedAt: new Date(0) }, ['running']],
    ['budget-held', { budgetParkedAt: new Date(0) }, ['running']],
    // Nothing advances a dead task, so its rows say nothing.
    ['dead', { deadAt: new Date(0) }, []],
  ])('counts a %s task by what can still run', (_kind, task, statuses) => {
    expect(busyStepStatuses(task)).toEqual(statuses);
  });
});

describe('the worker side of the queue', () => {
  const task = (name: string, data: Record<string, unknown> = {}) =>
    h.bull.processor!({
      name,
      data,
      updateData: async (next: unknown) => {
        h.state.updates.push([next, h.state.runners.get(APP)?.bindings]);
      },
    } as never);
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

  it('marks the job before it removes a runner, so a restart finishes the replacement', async () => {
    appRunner();
    startRuntimeAccessWorker(async () => []);

    await task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK });

    expect(h.state.updates).toEqual([[{ taskId: TASK, replacing: true }, PUBLISHED]]);
  });

  it('finishes a replacement it began before a restart: the app is booted again', async () => {
    appRunner('{}');
    startRuntimeAccessWorker(async () => []);

    await expect(
      task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK, replacing: true }),
    ).resolves.toBe('replaced');

    expect(h.state.calls.map(([name]) => name)).toEqual([
      'ensureAppRunnerStarted',
      'relaunchAppIfDown',
    ]);
  });

  it('restores a DDEV database that came back empty, even once access is on again', async () => {
    ddevRunner(false);
    h.state.access = true;
    startRuntimeAccessWorker(async () => []);

    await expect(
      task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK, replacing: true }),
    ).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([
      ['ensureDdevWithProgress', TASK, SUBPATH],
      ['restoreEmptyDdevDatabase', DDEV, TASK],
    ]);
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

  it('waits too when the runner was kept: a DDEV one has dumped the database by then', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ddevRunner();
    h.state.meanwhile = () => (h.state.busyStep = { id: 's1' });
    const enqueue = vi.fn(async () => {});

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('deferred');
    await queueRunnerAccessReconciles([listed()], enqueue);

    expect(enqueue).not.toHaveBeenCalled();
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
