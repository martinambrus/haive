import { randomBytes } from 'node:crypto';
import { serializeError } from '@haive/shared/logger';
import { AppRelaunchError } from '../sandbox/app-relaunch-error.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNNER_SUBPATH_LABEL,
  RUNTIME_ACCESS_JOB_NAMES,
  appRunnerName,
  ddevRunnerName,
} from '@haive/shared';
import { bootFailureDetails, serializeBootError } from '../sandbox/boot-failure.js';
import { appRunnerExec } from '../sandbox/app-runner.js';
import { DdevRestoreRefused, runnerExec } from '../sandbox/ddev-runner.js';
import {
  RUNNER_FENCE_WAIT_MS,
  runnerSessionOpen,
  taskRunnerBusy,
  whileRunnerBusy,
} from '../sandbox/runner-activity.js';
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
    /** The column a step or a CLI run was stamped on after the job began: its query must ask. */
    stepStamp: undefined as string | undefined,
    cliStamp: undefined as string | undefined,
    /** The DDEV database is owed a restore and may hold later work. */
    unrestored: false,
    detachedVolume: undefined as string | undefined,
    restoreOwed: undefined as string | null | undefined,
    /** What happens while a replacement is under way, before its removal. */
    meanwhile: null as null | (() => unknown),
    /** The job's data writes, each with the app runner's bindings as they stood then. */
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
    /** Runners that exist but are not running. */
    stopped: new Set<string>(),
    /** The task's step parked at the database save form. */
    saveForm: undefined as Record<string, unknown> | undefined,
    /** The task's database save decision; with none recorded it is still ahead. */
    saveState: undefined as Record<string, unknown> | undefined,
    /** The new runner does not come up: the old one is gone by then. */
    dies: null as Error | null,
    /** The replacements recorded as owed, by task id. */
    owed: new Map<string, string>(),
    removing: vi.fn<() => Promise<void>>(),
    restoring: vi.fn<() => Promise<void>>(),
    duringRecord: vi.fn<() => void>(),
    afterBusyCheck: vi.fn<() => void>(),
    /** What was recorded when a runner was removed. */
    owedAtRemoval: undefined as string | undefined,
    /** The relaunched app never answers. */
    unanswered: false,
    relaunchFailure: null as Error | null,
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const failed = (stderr: string) => Object.assign(new Error('docker failed'), { stderr });
  const docker = async (_command: string, args: string[]) => {
    const [verb, ...rest] = args;
    if (verb === 'exec') {
      const name = rest[0] === '-u' ? rest[2]! : rest[0]!;
      if (!state.runners.has(name)) throw failed(`Error: No such container: ${name}`);
      if (state.execError) throw failed(state.execError);
      if (state.stopped.has(name)) throw failed(`container ${name} is not running`);
      return out(state.sockets.get(name) ?? '  sl  local_address rem_address   st\n');
    }
    if (verb === 'ps') {
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      if (!state.runners.has(name)) return out('');
      const owner = state.runners.get(name)!.labels['haive.task.id'] ?? TASK;
      return out(`${state.stopped.has(name) ? 'exited' : 'running'}|${name}|${owner}`);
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
  getRedis: () => ({
    hget: async (_key: string, field: string) => h.state.owed.get(field) ?? null,
    hset: async (_key: string, field: string, value: string) => {
      h.state.owed.set(field, value);
      h.state.duringRecord();
    },
    hdel: async (_key: string, field: string) => {
      h.state.owed.delete(field);
    },
    hkeys: async () => [...h.state.owed.keys()],
  }),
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
      taskEvents: {
        findFirst: async () =>
          h.state.restoreOwed === undefined
            ? undefined
            : {
                payload: {
                  restored: false,
                  snapshot: h.state.restoreOwed,
                  detachedVolume: h.state.detachedVolume,
                },
              },
      },
      taskSteps: {
        findFirst: async ({ where }: { where: SQL }) => {
          const { sql, params } = new PgDialect().sqlToQuery(where);
          if (params.includes('11g-save-database') && params.includes('waiting_form'))
            return h.state.saveForm;
          if (!sql.includes('"started_at"')) return h.state.busyStep;
          return h.state.stepStamp && sql.includes(`"${h.state.stepStamp}"`)
            ? { id: 'ran-step' }
            : undefined;
        },
      },
      taskDatabaseStates: { findFirst: async () => h.state.saveState },
      cliInvocations: {
        findFirst: async ({ where }: { where: SQL }) =>
          h.state.cliStamp &&
          new PgDialect().sqlToQuery(where).sql.includes(`"${h.state.cliStamp}"`)
            ? { id: 'ran-cli' }
            : h.state.ranSince,
      },
    },
  }),
}));
vi.mock('../sandbox/runtime-runner-reaper.js', async (original) => ({
  ...(await original<typeof import('../sandbox/runtime-runner-reaper.js')>()),
  runnerSettled: async () => {
    const settled = h.state.settled;
    h.state.afterBusyCheck();
    return settled;
  },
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
    const name = appRunnerName(taskId);
    const handle = { container: name, projectDir: `/repos/${subpath}` };
    const old = h.state.runners.get(name);
    // As the real ensure: a running runner that publishes what it may is kept. One that is stopped,
    // or publishes for the other setting, is removed first, and a missing one is created.
    if (old && old.bindings === '{}' && !h.state.stopped.has(name)) return handle;
    if (old) {
      await h.state.meanwhile?.();
      const removed = await opts.removalGuard!(async () => {
        h.state.owedAtRemoval = h.state.owed.get(taskId);
        await h.state.removing();
        h.state.runners.delete(name);
        h.state.stopped.delete(name);
      });
      if (!removed) return handle;
      // Admission yields after removal, before the new container exists.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (h.state.dies) throw h.state.dies;
    h.state.runners.set(name, {
      labels: { [RUNNER_SUBPATH_LABEL]: subpath },
      image: imageTag,
      bindings: old && h.state.keepsPort ? old.bindings : '{}',
    });
    return handle;
  },
  retireAppRunner: async (taskId: string, removalGuard: Guard) => {
    h.state.calls.push(['retireAppRunner', taskId]);
    await h.state.meanwhile?.();
    return removalGuard(async () => {
      await h.state.removing();
      if (!h.state.keepsPort) h.state.runners.delete(appRunnerName(taskId));
    });
  },
}));
vi.mock('../sandbox/ddev-runner.js', async (original) => ({
  ...(await original<typeof import('../sandbox/ddev-runner.js')>()),
  ddevHoldsUnrestoredWork: async () => h.state.unrestored,
  explicitlyOmitsDatabase: async () => !!h.state.detachedVolume,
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
    probe?: { anyStatus?: boolean },
  ) => {
    h.state.launchStillWanted = ctx.launchStillWanted;
    h.state.calls.push(['relaunchAppIfDown', handle, app, probe]);
    if (h.state.relaunchFailure) throw h.state.relaunchFailure;
    return !h.state.unanswered;
  },
  ensureDdevWithProgress: async (
    ctx: { taskId: string },
    subpath: string,
    opts: { removalGuard?: Guard; handlesPendingRestore?: boolean } = {},
  ) => {
    h.state.calls.push(['ensureDdevWithProgress', ctx.taskId, subpath]);
    if (h.state.ensureFails) throw h.state.ensureFails;
    const name = ddevRunnerName(ctx.taskId);
    const handle = { container: name, projectDir: `/repos/${subpath}` };
    const old = h.state.runners.get(name);
    const reuse = () => {
      if (
        h.state.restoreOwed !== undefined &&
        !h.state.detachedVolume &&
        !opts.handlesPendingRestore
      )
        throw new DdevRestoreRefused('restore_failed', 'The database could not be restored.');
      return handle;
    };
    if (old && !old.labels['haive.ddev.httpsport'] && !h.state.stopped.has(name)) return reuse();
    if (old) {
      await h.state.meanwhile?.();
      const removed = await opts.removalGuard!(async () => {
        h.state.runners.delete(name);
        h.state.stopped.delete(name);
      });
      if (!removed) return reuse();
    }
    if (h.state.dies) throw h.state.dies;
    h.state.runners.set(name, {
      labels: old && h.state.keepsPort ? old.labels : { [RUNNER_SUBPATH_LABEL]: subpath },
      image: 'ddev:1',
      bindings: DB_ONLY,
    });
    // The real restore itself goes through the runner exec fence.
    await whileRunnerBusy(name, () => h.state.restoring());
    return handle;
  },
}));
vi.mock('../step-engine/steps/workflow/_task-meta.js', () => ({
  loadAppBootOutput: async () => h.state.boot,
}));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
/** What a job records about the runner it is about to remove. */
const APP_PLAN = { app: { repoSubpath: SUBPATH, imageTag: 'env:1', port: 3000 } };
const DDEV_PLAN = { ddev: { repoSubpath: SUBPATH } };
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
  h.state.stopped.clear();
  h.state.saveForm = undefined;
  h.state.saveState = undefined;
  h.state.dies = null;
  h.state.owed.clear();
  h.state.removing.mockReset();
  h.state.restoring.mockReset();
  h.state.duringRecord.mockReset();
  h.state.afterBusyCheck.mockReset();
  h.state.owedAtRemoval = undefined;
  h.state.unanswered = false;
  h.state.relaunchFailure = null;
  h.state.busyStep = undefined;
  h.state.ranSince = undefined;
  h.state.stepStamp = undefined;
  h.state.cliStamp = undefined;
  h.state.detachedVolume = undefined;
  h.state.unrestored = false;
  h.state.restoreOwed = undefined;
  h.state.meanwhile = null;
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
        { anyStatus: true },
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

  it('reconciles DDEV while another task with the same prefix holds the app name', async () => {
    ddevRunner();
    appRunner();
    const foreign = h.state.runners.get(APP)!;
    foreign.labels['haive.task.id'] = '00000000-ffff-4fff-8fff-ffffffffffff';
    h.state.sockets.set(APP, socket(9223));

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');
    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
    expect(h.state.runners.get(APP)).toBe(foreign);
  });

  it('checks the task’s own sessions even when the other runner name collides', async () => {
    ddevRunner();
    appRunner();
    h.state.runners.get(DDEV)!.labels['haive.task.id'] = '00000000-ffff-4fff-8fff-ffffffffffff';
    h.state.sockets.set(APP, socket(9223));
    await expect(runnerSessionOpen(TASK)).resolves.toBe(true);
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

  // A quick migration can start and finish between the database save and the removal.
  it.each([
    ['a step started and finished', () => (h.state.stepStamp = 'started_at')],
    ['a running step finished', () => (h.state.stepStamp = 'ended_at')],
    ['a step parked at a form', () => (h.state.stepStamp = 'waiting_started_at')],
    ['a running CLI run finished', () => (h.state.cliStamp = 'ended_at')],
  ])('keeps the DDEV runner when %s while its database was saved', async (_what, ran) => {
    ddevRunner();
    h.state.meanwhile = ran;

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.has(DDEV)).toBe(true);
  });

  // A replacement recorded as owed may find its runner booted again and in use.
  it.each([
    ['a step runs on the DDEV runner', () => ddevRunner(false), DDEV_PLAN, 'busyStep'],
    ['an exec is attached to the DDEV runner', () => ddevRunner(false), DDEV_PLAN, 'settled'],
    ['a step runs on the app runner', () => appRunner('{}'), APP_PLAN, 'busyStep'],
  ] as const)('waits to finish a replacement while %s', async (_why, boot, replacing, use) => {
    boot();
    if (use === 'busyStep') h.state.busyStep = { id: 's1' };
    else h.state.settled = false;

    await expect(reconcileRunnerAccess(TASK, { replacing })).resolves.toBe('deferred');

    expect(h.state.calls).toEqual([]);
  });

  // A retried worktree setup can have booted DDEV on another workspace since the record.
  it('finishes a DDEV replacement on the workspace its runner serves', async () => {
    ddevRunner(false);
    const stale = { ddev: { repoSubpath: 'u1/r1/.haive/worktrees/old' } };

    await expect(reconcileRunnerAccess(TASK, { replacing: stale })).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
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

  it.each([
    ['replacement', 'running'],
    ['removal', 'failed'],
  ])('defers a DDEV %s that would drop unrestored work', async (_what, status) => {
    ddevRunner();
    h.state.task = { repositoryId: null, status };
    h.state.unrestored = true;

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.calls).toEqual([]);
    expect(h.state.runners.has(DDEV)).toBe(true);
  });

  // A stopped runner cannot be counted, but one that is gone has nothing left to drop.
  it('boots a removed DDEV runner again while its database is owed a restore', async () => {
    h.state.unrestored = true;

    await expect(reconcileRunnerAccess(TASK, { replacing: DDEV_PLAN })).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
  });

  it('fails when the removal leaves a port published', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };
    h.state.keepsPort = true;

    await expect(reconcileRunnerAccess(TASK)).rejects.toThrow(/still publishes/);
  });

  // A removal cut off by a restart has nothing to finish, so nothing is recorded for one.
  it('records nothing before it removes a runner', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('removed');

    expect(h.state.owed.size).toBe(0);
  });

  it('boots nothing to finish a replacement cut off before the task was held', async () => {
    appRunner('{}');
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: APP_PLAN })).resolves.toBe('nothing');

    expect(h.state.calls).toEqual([]);
    expect(h.state.runners.has(APP)).toBe(true);
  });

  // An ensure restores a database still owed one, so nothing has to be done for it here.
  it('leaves a failed task its DDEV database to the next ensure', async () => {
    ddevRunner(false);
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: DDEV_PLAN })).resolves.toBe('nothing');

    expect(h.state.calls).toEqual([]);
  });

  it('removes a runner that replacement never got to', async () => {
    appRunner();
    h.state.task = { repositoryId: null, status: 'failed' };

    await expect(reconcileRunnerAccess(TASK, { replacing: APP_PLAN })).resolves.toBe('removed');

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

// 11g exports from the running runner and never boots one, so a parked task keeps a DDEV runner.
describe('a database save still ahead', () => {
  const parked = (status = 'waiting_user') => {
    ddevRunner();
    h.state.task = { repositoryId: null, status };
  };

  it('keeps the DDEV runner while the save form is open', async () => {
    parked();
    h.state.saveForm = { id: 'save-step' };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('busy');

    expect(h.state.calls).toEqual([]);
  });

  it.each(['waiting_user', 'waiting_pr'])(
    'replaces rather than removes the DDEV runner of a %s task',
    async (status) => {
      parked(status);

      await expect(reconcileRunnerAccess(TASK)).resolves.toBe('replaced');

      expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
      expect(h.state.runners.has(DDEV)).toBe(true);
    },
  );

  it('keeps it when the task reaches the save form while it is being replaced', async () => {
    parked();
    h.state.meanwhile = () => (h.state.saveForm = { id: 'save-step' });

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.get(DDEV)!.labels['haive.ddev.httpsport']).toBe('41001');
  });

  it.each(['saved', 'discarded'])('removes it once the database was %s', async (outcome) => {
    parked();
    h.state.saveState = { outcome };

    await expect(reconcileRunnerAccess(TASK)).resolves.toBe('removed');

    expect(h.state.calls).toEqual([['retireDdevRunner', TASK, SUBPATH]]);
  });
});

// The worker dies after the old runner is gone: the redelivered job still has to bring it back.
describe('a replacement a restart interrupted', () => {
  it('finishes runtime access for a replacement whose old volume was detached', async () => {
    ddevRunner(false);
    h.state.owed.set(TASK, JSON.stringify(DDEV_PLAN));
    h.state.restoreOwed = 'haive-pre-rename-' + TASK + '-saved';
    h.state.detachedVolume = 'old-volume';
    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
    expect(h.state.owed.has(TASK)).toBe(false);
  });
  const owe = (plan: unknown) => h.state.owed.set(TASK, JSON.stringify(plan));
  /** Runs one job until the new runner fails to come up, as a restart cuts it off. */
  const interrupted = async () => {
    h.state.dies = new Error('worker restarted');
    await expect(runRunnerAccessJob(TASK)).rejects.toThrow('worker restarted');
    h.state.dies = null;
    h.state.calls = [];
  };

  it('boots the app runner again from what was recorded, and relaunches the app', async () => {
    appRunner();
    await interrupted();
    expect(h.state.runners.has(APP)).toBe(false);

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');

    expect(h.state.calls.map(([name]) => name)).toEqual([
      'ensureAppRunnerStarted',
      'relaunchAppIfDown',
    ]);
    expect(h.state.calls[0]).toEqual(['ensureAppRunnerStarted', TASK, SUBPATH, 'env:1', 3000]);
    expect(h.state.runners.has(APP)).toBe(true);
    expect(h.state.owed.size).toBe(0);
  });

  it('starts again a runner left stopped', async () => {
    appRunner();
    h.state.stopped.add(APP);
    owe(APP_PLAN);

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');

    expect(h.state.stopped.has(APP)).toBe(false);
    expect(h.state.runners.get(APP)!.bindings).toBe('{}');
  });

  it.each(['running', 'waiting_user'])(
    'boots the DDEV runner of a %s task again',
    async (status) => {
      ddevRunner();
      h.state.task = { repositoryId: null, status };
      await interrupted();
      expect(h.state.runners.has(DDEV)).toBe(false);

      await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');

      expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
    },
  );

  it('boots nothing for a task that no longer wants the runner, and drops the record', async () => {
    h.state.task = { repositoryId: null, status: 'failed' };
    owe(APP_PLAN);

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('nothing');

    expect(h.state.calls).toEqual([]);
    expect(h.state.owed.size).toBe(0);
  });
});

describe('a replacement that did not run', () => {
  it('keeps its record, and the sweep queues it again though no runner publishes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    appRunner();
    h.state.dies = new Error('docker run failed');
    await expect(runRunnerAccessJob(TASK)).rejects.toThrow('docker run failed');
    expect(h.state.runners.has(APP)).toBe(false);
    const enqueue = vi.fn(async () => {});

    await queueRunnerAccessReconciles([], enqueue);
    expect(enqueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_000 + 1);
    await queueRunnerAccessReconciles([], enqueue);

    expect(enqueue).toHaveBeenCalledExactlyOnceWith(TASK);
    h.state.dies = null;
    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
    expect(h.state.runners.get(APP)!.bindings).toBe('{}');
    expect(h.state.owed.size).toBe(0);
  });

  it.each([
    ['stop', 'running'],
    ['rm', 'running'],
    ['stop', 'failed'],
    ['rm', 'failed'],
  ])('keeps a failed docker %s distinct from relaunch for a %s task', async (command, status) => {
    appRunner();
    h.state.task = { repositoryId: null, status };
    const output = randomBytes(16).toString('hex');
    const failure = Object.assign(new Error(output), {
      cmd: `docker ${command}`,
      stderr: output,
      code: 1,
    });
    // A wrapper must work even when the command error cannot be marked in place.
    h.state.removing.mockRejectedValueOnce(command === 'rm' ? Object.freeze(failure) : failure);
    const error = await runRunnerAccessJob(TASK).catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(AppRelaunchError);
    expect(String(error)).not.toContain(output);
    const logged = serializeError(error);
    expect(JSON.stringify(logged)).not.toContain(output);
    expect(logged).toMatchObject({
      type: 'AppRunnerRemovalError',
      message: `Could not remove app runner ${APP}`,
      cause: { name: 'Error', code: 1 },
    });
    expect(error).toMatchObject({
      message: `Could not remove app runner ${APP}`,
      cause: failure,
      bootDetails: { reason: 'app_start_failed', container: APP },
    });
    expect(bootFailureDetails(error)).toEqual({
      container: APP,
      reason: 'nonzero_exit',
      exitCode: 1,
    });
    const bootLogged = serializeBootError(error);
    expect(bootLogged).toMatchObject({
      message: `Could not remove app runner ${APP}`,
      cause: { name: 'Error', code: 1 },
    });
    expect(JSON.stringify(bootLogged)).not.toContain(output);
    expect(h.state.runners.has(APP)).toBe(true);
    expect(h.state.owed.has(TASK)).toBe(status === 'running');
  });

  it('reports a replacement boot command failure as a relaunch failure', async () => {
    appRunner();
    const output = randomBytes(16).toString('hex');
    h.state.dies = Object.assign(new Error(output), {
      cmd: output,
      stderr: 'open /repos/' + SUBPATH + '/app.js:7 from /host/private',
      code: 125,
    });
    const error = await runRunnerAccessJob(TASK).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AppRelaunchError);
    expect(error).toMatchObject({ message: 'open app.js:7 from [path]', cause: h.state.dies });
    expect(JSON.stringify(serializeError(error))).not.toContain(output);
    expect(bootFailureDetails(error)).toEqual({
      container: APP,
      reason: 'nonzero_exit',
      exitCode: 125,
    });
    expect(h.state.owed.has(TASK)).toBe(true);
  });

  it('keeps project files and hides host paths when a replacement relaunch throws', async () => {
    appRunner();
    h.state.relaunchFailure = Object.assign(new Error('exec failed'), {
      stderr: 'open /repos/' + SUBPATH + '/app.js:7 from /host/private',
    });

    const err = await runRunnerAccessJob(TASK).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: 'open app.js:7 from [path]' });
    expect(bootFailureDetails(err)).toEqual({ container: APP, reason: 'spawn_failed' });
    expect(h.state.owed.has(TASK)).toBe(true);
  });

  it('keeps its record while the relaunched app does not answer', async () => {
    appRunner();
    h.state.unanswered = true;

    const err = await runRunnerAccessJob(TASK).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: expect.stringContaining('did not answer') });
    expect(bootFailureDetails(err)).toEqual({ container: APP, reason: 'app_unresponsive' });
    expect(h.state.owed.has(TASK)).toBe(true);

    h.state.unanswered = false;
    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
    expect(h.state.owed.size).toBe(0);
  });

  it.each(['haive-access-task-0', null])(
    'retries a serving replacement still owed a restore (%s)',
    async (snapshot) => {
      // The runner already has the right ports and zero tables. The queue checks the restore itself.
      ddevRunner(false);
      h.state.owed.set(TASK, JSON.stringify(DDEV_PLAN));
      h.state.restoreOwed = snapshot;

      await expect(runRunnerAccessJob(TASK)).resolves.toBe('deferred');
      expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
      expect(h.state.owed.get(TASK)).toBe(JSON.stringify(DDEV_PLAN));

      h.state.restoreOwed = undefined;
      await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
      expect(h.state.owed.has(TASK)).toBe(false);
    },
  );

  it('keeps its record when the DDEV runner fails to boot', async () => {
    ddevRunner();
    h.state.dies = new Error('ddev start failed');
    await expect(runRunnerAccessJob(TASK)).rejects.toThrow('ddev start failed');
    h.state.dies = null;
    h.state.calls = [];

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');

    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
    expect(h.state.owed.size).toBe(0);
  });

  it('keeps the record of a replacement it had to put off', async () => {
    ddevRunner(false);
    h.state.owed.set(TASK, JSON.stringify(DDEV_PLAN));
    h.state.busyStep = { id: 's1' };

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('deferred');
    expect(h.state.owed.has(TASK)).toBe(true);

    h.state.busyStep = undefined;
    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');
    expect(h.state.owed.size).toBe(0);
  });

  // A step may have booted the runner again meanwhile, on another image.
  it('boots a runner that exists by its own image, not the recorded one', async () => {
    appRunner('{}');
    h.state.owed.set(TASK, JSON.stringify({ app: { ...APP_PLAN.app, imageTag: 'env:0' } }));

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('replaced');

    expect(h.state.calls[0]).toEqual(['ensureAppRunnerStarted', TASK, SUBPATH, 'env:1', 3000]);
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

describe('commands during a background replacement', () => {
  // Start the command from outside the boot's async context.
  function pause(at: typeof h.state.removing) {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    at.mockImplementationOnce(() => {
      entered.resolve();
      return resume.promise;
    });
    return { entered: entered.promise, resume: resume.resolve };
  }

  it('runs an exec queued during removal on the new app runner', async () => {
    appRunner();
    const removal = pause(h.state.removing);
    const job = runRunnerAccessJob(TASK);
    await removal.entered;
    const command = appRunnerExec({ taskId: TASK, container: APP, projectDir: '/p' }, 'pwd');
    removal.resume();

    await expect(job).resolves.toBe('replaced');
    await expect(command).resolves.toMatchObject({ exitCode: 0 });
  });

  it('holds a command arriving during boot until the DDEV restore finishes', async () => {
    ddevRunner();
    const restore = pause(h.state.restoring);
    const job = runRunnerAccessJob(TASK);
    await restore.entered;
    h.state.sockets.set(DDEV, 'empty');
    const command = runnerExec({ taskId: TASK, container: DDEV, projectDir: '/p' }, 'write');
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.state.sockets.set(DDEV, 'restored');
    restore.resume();

    await expect(job).resolves.toBe('replaced');
    await expect(command).resolves.toEqual({ exitCode: 0, output: 'restored' });
  });

  it('fails the queued exec when the app boot throws and lets later commands through', async () => {
    appRunner();
    const removal = pause(h.state.removing);
    h.state.dies = new Error('boot failed');
    const job = runRunnerAccessJob(TASK);
    await removal.entered;
    const handle = { taskId: TASK, container: APP, projectDir: '/p' };
    const command = appRunnerExec(handle, 'pwd');
    removal.resume();

    await expect(job).rejects.toThrow('boot failed');
    await expect(command).resolves.toMatchObject({
      exitCode: 1,
      output: expect.stringMatching(/replacement/i),
    });
    appRunner('{}');
    await expect(appRunnerExec(handle, 'pwd')).resolves.toMatchObject({ exitCode: 0 });
  });

  it('fails a waiting command when ensure returns a handle still owed a restore', async () => {
    ddevRunner();
    const restore = pause(h.state.restoring);
    const job = runRunnerAccessJob(TASK);
    await restore.entered;
    const run = vi.fn(async () => 'ran');
    const command = whileRunnerBusy(DDEV, run);
    h.state.restoreOwed = 'haive-access-task-0';
    restore.resume();

    await expect(job).resolves.toBe('deferred');
    await expect(command).rejects.toThrow(/restore/i);
    expect(run).not.toHaveBeenCalled();
    expect(taskRunnerBusy(TASK)).toBe(false);
  });

  it('times out without running a command even after the replacement finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ddevRunner();
    const restore = pause(h.state.restoring);
    const job = runRunnerAccessJob(TASK);
    await restore.entered;
    const run = vi.fn(async () => 'ran');
    const command = whileRunnerBusy(DDEV, run, 5).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(5);
    const result = await Promise.race([command, Promise.resolve('still waiting')]);
    restore.resume();

    await expect(job).resolves.toBe('replaced');
    expect(result).toEqual(
      expect.objectContaining({ message: expect.stringMatching(/timed out.*runner/i) }),
    );
    expect(RUNNER_FENCE_WAIT_MS).toBe(60 * 60_000);
    expect(run).not.toHaveBeenCalled();
    expect(taskRunnerBusy(TASK)).toBe(false);
  });
});

describe('the worker side of the queue', () => {
  const task = (name: string, data: Record<string, unknown> = {}) =>
    h.bull.processor!({
      name,
      data,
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

  it('records a replacement before it removes the runner', async () => {
    appRunner();
    startRuntimeAccessWorker(async () => []);

    await task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK });

    expect(JSON.parse(h.state.owedAtRemoval!)).toEqual(APP_PLAN);
    expect(h.state.owed.size).toBe(0);
  });

  it('keeps the runner for an exec arriving during the Redis write', async () => {
    appRunner();
    const original = h.state.runners.get(APP);
    let command: ReturnType<typeof appRunnerExec> | undefined;
    h.state.duringRecord.mockImplementationOnce(() => {
      command = appRunnerExec({ taskId: TASK, container: APP, projectDir: '/repos/u1/r1' }, 'pwd');
    });

    const outcome = await runRunnerAccessJob(TASK);

    await expect(command).resolves.toMatchObject({ exitCode: 0 });
    expect(outcome).toBe('deferred');
    expect(h.state.runners.get(APP)).toBe(original);
    expect(h.state.owed.has(TASK)).toBe(false);
  });

  it('keeps the original runner for an exec after the second probe checked activity', async () => {
    appRunner();
    const original = h.state.runners.get(APP);
    const checked = Promise.withResolvers<void>();
    h.state.duringRecord.mockImplementationOnce(() => {
      // runnerSettled has read the busy count and is awaiting Docker and the live CLI read.
      h.state.afterBusyCheck.mockImplementationOnce(checked.resolve);
    });

    const job = runRunnerAccessJob(TASK);
    await checked.promise;
    const command = appRunnerExec({ taskId: TASK, container: APP, projectDir: '/p' }, 'pwd');

    await expect(job).resolves.toBe('deferred');
    await expect(command).resolves.toMatchObject({ exitCode: 0 });
    expect(h.state.runners.get(APP)).toBe(original);
    expect(h.state.owed.has(TASK)).toBe(false);
  });

  it('undoes the replacement record when the second probe throws', async () => {
    appRunner();
    const original = h.state.runners.get(APP);
    const failure = new Error('runner probe failed');
    h.state.duringRecord.mockImplementationOnce(() => {
      h.state.afterBusyCheck.mockImplementationOnce(() => {
        throw failure;
      });
    });

    await expect(runRunnerAccessJob(TASK)).rejects.toBe(failure);

    expect(h.state.runners.get(APP)).toBe(original);
    expect(h.state.owed.has(TASK)).toBe(false);
  });

  it('defers a failed restore when the removal guard keeps the runner', async () => {
    ddevRunner();
    const original = h.state.runners.get(DDEV);
    const previous = JSON.stringify(DDEV_PLAN);
    h.state.owed.set(TASK, previous);
    h.state.restoreOwed = 'haive-access-task-0';
    h.state.duringRecord.mockImplementationOnce(() => {
      h.state.busyStep = { id: 's1' };
    });

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('deferred');
    expect(h.state.runners.get(DDEV)).toBe(original);
    expect(h.state.owed.get(TASK)).toBe(previous);
  });

  it('preserves the prior plan when a step starts during the Redis write', async () => {
    ddevRunner();
    const original = h.state.runners.get(DDEV);
    const previous = JSON.stringify({ ddev: { repoSubpath: 'u1/old' } });
    h.state.owed.set(TASK, previous);
    h.state.duringRecord.mockImplementationOnce(() => {
      h.state.busyStep = { id: 's1' };
    });

    await expect(runRunnerAccessJob(TASK)).resolves.toBe('deferred');

    expect(h.state.runners.get(DDEV)).toBe(original);
    expect(h.state.owed.get(TASK)).toBe(previous);
  });

  it('records nothing for a runner it was refused', async () => {
    appRunner();
    h.state.meanwhile = () => (h.state.busyStep = { id: 's1' });
    startRuntimeAccessWorker(async () => []);

    await expect(task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK })).resolves.toBe(
      'deferred',
    );

    expect(h.state.owed.size).toBe(0);
  });

  it('finishes a replacement it began before a restart: the app is booted again', async () => {
    appRunner('{}');
    h.state.owed.set(TASK, JSON.stringify(APP_PLAN));
    startRuntimeAccessWorker(async () => []);

    await expect(task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK })).resolves.toBe(
      'replaced',
    );

    expect(h.state.calls.map(([name]) => name)).toEqual([
      'ensureAppRunnerStarted',
      'relaunchAppIfDown',
    ]);
  });

  it('boots a DDEV runner it still owes, even once access is on again', async () => {
    ddevRunner(false);
    h.state.access = true;
    h.state.owed.set(TASK, JSON.stringify(DDEV_PLAN));
    startRuntimeAccessWorker(async () => []);

    await expect(task(RUNTIME_ACCESS_JOB_NAMES.RECONCILE_TASK, { taskId: TASK })).resolves.toBe(
      'replaced',
    );

    expect(h.state.calls).toEqual([['ensureDdevWithProgress', TASK, SUBPATH]]);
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
