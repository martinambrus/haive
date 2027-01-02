vi.mock('../repo/worktree-permissions.js', () => ({ ensureSandboxWritableTree: async () => {} }));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  lstatNoFollow: async () => null,
}));
// Fixture subpaths name no tree on disk; the mounts have their own tests.
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
  sweepRunnerMaskFiles: async () => {},
  removeRunnerMaskFiles: h.removeMasks,
}));
vi.mock('./checkout-identity.js', () => ({
  CHECKOUT_IDENTITY_LABEL: 'haive.checkout.identity',
  checkoutIdentity: async () => '1:2',
  runnerCheckoutMatches: async () => true,
}));
import { randomBytes } from 'node:crypto';
import { serializeError } from '@haive/shared/logger';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import {
  APP_RUNNER_LABEL,
  appRunnerName,
  ddevRunnerName,
  IDE_RUNNER_LABEL,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  configService,
  ideRunnerName,
  ideUserDataVolumeName,
  installId,
  repoIdeSessionId,
} from '@haive/shared';

interface Container {
  running: boolean;
  labels: Record<string, string>;
}

const h = vi.hoisted(() => ({
  containers: new Map<string, Container>(),
  calls: [] as string[][],
  task: undefined as Record<string, unknown> | undefined,
  repository: undefined as Record<string, unknown> | undefined,
  dockerFails: null as string | null,
  dockerOutput: '',
  findTask: vi.fn(),
  restore: vi.fn(),
  removeMasks: vi.fn(),
  down: vi.fn(),
  volumeRemove: vi.fn(),
  info: vi.fn(),
}));

vi.mock('./runtime-admission.js', () => ({ markBrowserDesktopDown: h.down }));

vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  logger: { child: () => ({ info: h.info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = async (_command: string, args: string[]) => {
    h.calls.push(args);
    if (args[0] === h.dockerFails)
      throw Object.assign(new Error(`docker ${args[0]} refused ${h.dockerOutput}`), {
        code: 1,
        stderr: h.dockerOutput,
      });
    const out = (stdout = '') => ({ stdout, stderr: '' });
    if (args[0] === 'ps') {
      const filters = args.filter((_, i) => args[i - 1] === '--filter');
      if (h.dockerFails === 'name' && filters.some((f) => f.startsWith('name=')))
        throw new Error('name listing failed');
      const rows = [...h.containers].filter(([name, c]) =>
        filters.every((f) => {
          if (f.startsWith('name=^/')) return name === f.slice('name=^/'.length, -1);
          if (!f.startsWith('label=')) throw new Error(`Unexpected filter: ${f}`);
          const [key, value] = f.slice(6).split('=');
          return key! in c.labels && (value === undefined || c.labels[key!] === value);
        }),
      );
      const format = args[args.indexOf('--format') + 1];
      if (!args.includes('--format')) return out(rows.map(([id]) => id).join('\n'));
      return out(
        rows
          .map(([id, c]) =>
            format!
              .replaceAll('{{.ID}}', id)
              .replaceAll('{{.Names}}', id)
              .replaceAll('{{.State}}', c.running ? 'running' : 'exited')
              .replace(/\{\{\.Label "([^"]+)"\}\}/g, (_, key: string) => c.labels[key] ?? ''),
          )
          .join('\n'),
      );
    }
    if (args[0] === 'inspect') {
      const c = h.containers.get(args.at(-1)!);
      if (!c) throw new Error('No such container');
      if (args[1] !== '-f') return out('[{}]');
      if (args[2] === '{{json .HostConfig.PortBindings}}') return out('{}');
      return out(
        args[2]!
          .replaceAll('{{.Name}}', '/' + args.at(-1))
          .replaceAll('{{.State.Status}}', c.running ? 'running' : 'exited')
          .replaceAll('{{.State.Running}}', String(c.running))
          .replaceAll('{{.State.StartedAt}}', '2026-01-01T00:00:00Z')
          .replace(
            /\{\{index \.Config.Labels "([^"]+)"\}\}/g,
            (_, key: string) => c.labels[key] ?? '<no value>',
          ),
      );
    }
    if (args[0] === 'rm') {
      for (const id of args.slice(1).filter((x) => !x.startsWith('-'))) h.containers.delete(id);
      return out();
    }
    if (args[0] === 'run') {
      const labels: Record<string, string> = {};
      args.forEach((arg, i) => {
        if (args[i - 1] !== '--label') return;
        const split = arg.indexOf('=');
        labels[arg.slice(0, split)] = arg.slice(split + 1);
      });
      h.containers.set(args[args.indexOf('--name') + 1]!, { running: true, labels });
      return out('created-id');
    }
    if (args[0] === 'exec' && args.at(-1)?.includes('ddev describe'))
      return out(
        JSON.stringify({ raw: { status: 'running', primary_url: 'https://fixture.ddev.site' } }),
      );
    if (['image', 'exec', 'cp', 'network', 'stop'].includes(args[0]!)) return out();
    throw new Error(`Unexpected docker call: ${args.join(' ')}`);
  };
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: run }),
    spawn: (_command: string, args: string[]) => {
      h.calls.push(args);
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('4\n'));
        child.emit('close', 0);
      });
      return child;
    },
  };
});
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: h.findTask },
      taskEvents: { findFirst: h.restore },
      repositories: { findFirst: async () => h.repository },
      taskDatabaseStates: { findFirst: async () => undefined },
    },
  }),
}));
vi.mock('./runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight',
  resolveRunnerCaps: async () => null,
  buildResourceLimitArgs: () => [],
}));
vi.mock('./runner-activity.js', async (original) => ({
  ...(await original<typeof import('./runner-activity.js')>()),
  runnerExecLive: async () => false,
  taskRunnerBusy: () => false,
  whileRunnerBusy: async (_name: string, fn: () => Promise<unknown>) => fn(),
  withRunnersFenced: async (_task: string, fn: (idle: () => boolean) => Promise<unknown>) =>
    fn(() => true),
}));
vi.mock('./docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./docker-runner.js')>()),
  defaultDockerRunner: { volumeRemove: h.volumeRemove, volumeExists: async () => false },
}));

import { getDb } from '../db.js';
import * as runnerProbe from './runner-probe.js';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from './runner-mounts.js';
import { RuntimeRunnerReaper } from './runtime-runner-reaper.js';
import {
  ensureDdevStarted,
  ddevSnapshotRestore,
  runnerHandleForTask,
  killTaskDdevRunners,
  startDdevRunner,
} from './ddev-runner.js';
import {
  ensureAppRunnerStarted,
  retireAppRunner,
  killTaskAppRunners,
  startAppRunner,
} from './app-runner.js';
import {
  killTaskIdeContainers,
  killRepoIdeRunner,
  listIdeRunnerSessions,
  startIdeRunner,
  stopIdeRunner,
} from './ide-runner.js';

const TASK = '00000000-0000-4000-8000-000000000001';
const REPO = '00000000-0000-4000-8000-000000000002';
const terminal = { id: TASK, status: 'completed', completedAt: new Date(0), voteScore: 0 };
function container(label: string | undefined, running = true, kind = 'haive.ddev'): Container {
  return {
    running,
    labels: {
      [kind]: '1',
      'haive.task.id': TASK,
      ...(label === undefined ? {} : { [INSTALL_LABEL]: label }),
    },
  };
}
function reaper() {
  return new RuntimeRunnerReaper({
    db: {
      query: { tasks: { findFirst: h.findTask }, taskEvents: { findFirst: h.restore } },
    } as unknown as Database,
  });
}

beforeEach(() => {
  vi.stubEnv('HAIVE_INSTALL_ID', 'rio');
  h.containers.clear();
  h.calls.length = 0;
  h.restore.mockReset();
  h.dockerFails = null;
  h.dockerOutput = '';
  h.info.mockClear();
  h.removeMasks.mockClear();
  h.down.mockClear();
  h.task = undefined;
  h.repository = undefined;
  h.findTask.mockReset().mockImplementation(async () => h.task);
  h.volumeRemove.mockReset().mockImplementation(async () => ({ ok: true }));
  vi.spyOn(configService, 'getNumber').mockResolvedValue(180);
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  // The browser-access switch is read past the cache.
  vi.spyOn(configService, 'getFresh').mockResolvedValue('false');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(['haive', 'rio'])('runtime cleanup ownership for install %s', (install) => {
  beforeEach(() => vi.stubEnv('HAIVE_INSTALL_ID', install));
  describe.each(['sweep', 'preemption'])('%s', (mode) => {
    it.each([
      ['foreign orphan', 'elsewhere', false, false],
      ['foreign runner with a matching task id', 'elsewhere', true, false],
      ['unknown legacy runner', undefined, false, false],
      ['known legacy terminal runner', undefined, true, true],
      ['own labeled orphan', 'own', false, true],
    ] as const)('%s', async (_name, label, known, remove) => {
      for (const kind of ['haive.ddev', APP_RUNNER_LABEL]) {
        for (const running of [true, false]) {
          h.containers.clear();
          h.calls.length = 0;
          h.task = known ? terminal : undefined;
          h.containers.set(
            'rio-fixture',
            container(label === 'own' ? installId() : label, running, kind),
          );
          if (mode === 'sweep') await reaper().sweep();
          else await reaper().reclaimOnePreemptible();
          expect(
            h.containers.has('rio-fixture'),
            `${kind}/${mode}/${running}/${label}/${known}`,
          ).toBe(!(remove && (running || mode === 'sweep')));
          if (remove && (running || mode === 'sweep'))
            expect(h.calls).toContainEqual(['rm', '-f', '-v', 'rio-fixture']);
        }
      }
    });
  });
});

it.each(['sweep', 'preemption'])(
  '%s keeps a legacy runner when its task lookup fails',
  async (mode) => {
    h.containers.set('rio-fixture', container(undefined));
    h.findTask.mockRejectedValue(new Error('database unavailable'));
    if (mode === 'sweep') await reaper().sweep();
    else await reaper().reclaimOnePreemptible();
    expect(h.containers.has('rio-fixture')).toBe(true);
  },
);

it.each(['sweep', 'preemption'])(
  '%s keeps a legacy runner if its task disappears during the pass',
  async (mode) => {
    h.containers.set('rio-fixture', container(undefined));
    h.findTask.mockResolvedValueOnce(terminal).mockResolvedValue(undefined);
    if (mode === 'sweep') await reaper().sweep();
    else await reaper().reclaimOnePreemptible();
    expect(h.containers.has('rio-fixture')).toBe(true);
  },
);

it('preemption keeps an owned runner when a failed task lookup would otherwise look like an orphan', async () => {
  h.containers.set('rio-fixture', container(installId()));
  h.findTask.mockRejectedValueOnce(new Error('database unavailable')).mockResolvedValue(undefined);
  await expect(reaper().reclaimOnePreemptible()).resolves.toBe(false);
  expect(h.containers.has('rio-fixture')).toBe(true);
});

it('reports an unowned container once across repeated sweep and preemption passes', async () => {
  h.containers.set('rio-log-once', container('elsewhere'));
  const instance = reaper();
  await instance.sweep();
  await instance.sweep();
  await instance.reclaimOnePreemptible();
  expect(h.containers.has('rio-log-once')).toBe(true);
  expect(h.info.mock.calls.filter(([fields]) => fields.id === 'rio-log-once')).toHaveLength(1);
});

it.each(['sweep', 'preemption'])(
  'clears only the reaped runner’s browser surcharge on %s',
  async (mode) => {
    h.task = terminal;
    for (const [kind, name] of [
      ['haive.ddev', ddevRunnerName(TASK)],
      [APP_RUNNER_LABEL, appRunnerName(TASK)],
    ] as const) {
      h.down.mockClear();
      h.containers.set(name, container(installId(), true, kind));
      if (mode === 'sweep') await reaper().sweep();
      else await reaper().reclaimOnePreemptible();
      expect(h.down).toHaveBeenCalledExactlyOnceWith(name);
    }
  },
);

it('clears an orphan’s browser surcharge by container name without a task label', async () => {
  const orphan = container(installId());
  delete orphan.labels['haive.task.id'];
  h.containers.set('rio-ddev-orphan', orphan);
  await reaper().sweep();
  expect(h.down).toHaveBeenCalledExactlyOnceWith('rio-ddev-orphan');
});

it('keeps the browser surcharge when a failed reap leaves a live runner', async () => {
  h.task = terminal;
  h.containers.set(appRunnerName(TASK), container(installId(), true, APP_RUNNER_LABEL));
  h.dockerFails = 'rm';
  await expect(reaper().sweep()).resolves.toEqual({ scanned: 1, reaped: 0 });
  expect(h.info).not.toHaveBeenCalledWith(expect.anything(), 'reaped leaked runtime runner');
  expect(h.down).not.toHaveBeenCalled();
});

it.each(['absent', 'unknown'] as const)(
  'checks the name after a failed reap (%s)',
  async (state) => {
    h.task = terminal;
    const name = appRunnerName(TASK);
    h.containers.set(name, container(installId(), true, APP_RUNNER_LABEL));
    h.dockerFails = 'rm';
    const probe = vi
      .spyOn(runnerProbe, 'probeRunner')
      .mockResolvedValueOnce(
        state === 'absent'
          ? { state }
          : { state, error: new runnerProbe.RunnerProbeError(name, new Error('unavailable')) },
      );
    await expect(reaper().sweep()).resolves.toEqual({
      scanned: 1,
      reaped: state === 'absent' ? 1 : 0,
    });
    expect(probe).toHaveBeenCalledWith(name);
    expect(h.down).toHaveBeenCalledTimes(state === 'absent' ? 1 : 0);
  },
);

describe('label-selected task-end cleanup', () => {
  describe.each([
    ['haive.ddev', ddevRunnerName, killTaskDdevRunners],
    [APP_RUNNER_LABEL, appRunnerName, killTaskAppRunners],
  ] as const)('%s mask cleanup', (kind, runnerName, kill) => {
    it.each([true, false])(
      'clears the browser surcharge at task end (runner present: %s)',
      async (present) => {
        const name = runnerName(TASK);
        if (present) h.containers.set(name, container(installId(), true, kind));
        await expect(kill(TASK)).resolves.toBe(present ? 1 : 0);
        expect(h.down).toHaveBeenCalledExactlyOnceWith(name);
      },
    );

    it.each(['collision', 'listing fault', 'absent'])(
      'preserves the removal result on %s',
      async (mode) => {
        const name = runnerName(TASK);
        h.containers.set('rio-own', container(installId(), true, kind));
        if (mode === 'collision') {
          const foreign = container(installId(), true, kind);
          foreign.labels['haive.task.id'] = '00000000-ffff-4fff-8fff-ffffffffffff';
          h.containers.set(name, foreign);
        }
        if (mode === 'listing fault') h.dockerFails = 'name';

        await expect(kill(TASK)).resolves.toBe(1);
        expect([...h.containers.keys()]).toEqual(mode === 'collision' ? [name] : []);
        if (mode === 'absent') expect(h.removeMasks).toHaveBeenCalledExactlyOnceWith(name);
        else expect(h.removeMasks).not.toHaveBeenCalled();
        if (mode !== 'absent') expect(h.down).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    ['haive.ddev', killTaskDdevRunners],
    [APP_RUNNER_LABEL, killTaskAppRunners],
    [IDE_RUNNER_LABEL, (taskId: string) => killTaskIdeContainers(taskId, getDb())],
  ] as const)(
    '%s removes only owned runners, including a legacy runner of a known task',
    async (kind, kill) => {
      for (const known of [false, true]) {
        h.containers.clear();
        h.task = known ? terminal : undefined;
        h.containers.set('rio-own', container(installId(), true, kind));
        h.containers.set('rio-foreign', container('elsewhere', true, kind));
        h.containers.set('rio-legacy', container(undefined, true, kind));
        expect(await kill(TASK)).toBe(known ? 2 : 1);
        expect([...h.containers.keys()]).toEqual(
          known ? ['rio-foreign'] : ['rio-foreign', 'rio-legacy'],
        );
      }
    },
  );
});

it.each(['ps', 'inspect', 'rm'])(
  'task-end DDEV cleanup rejects when docker %s fails, so no removal is assumed',
  async (command) => {
    h.containers.set('rio-own', container(installId(), true, 'haive.ddev'));
    h.dockerFails = command;
    h.dockerOutput = randomBytes(16).toString('hex');
    if (command === 'inspect') {
      h.task = { ...terminal, status: 'failed', repositoryId: REPO };
      h.restore.mockResolvedValue({ payload: { restored: false, snapshot: 'saved' } });
    }
    const result = killTaskDdevRunners(TASK);
    if (command === 'ps')
      await expect(result).rejects.toMatchObject({ name: 'RunnerProbeError', reason: 'probe' });
    else await expect(result).rejects.toThrow(`docker ${command} refused`);
    const logged = serializeError(await result.catch((err: unknown) => err));
    expect(JSON.stringify(logged)).not.toContain(h.dockerOutput);
    // The unrestored-work check classifies its inspect as a runner failure; the exit code stays.
    if (command === 'ps')
      expect(logged).toMatchObject({ type: 'RunnerProbeError', cause: { name: 'Error', code: 1 } });
    else
      expect(logged).toEqual({
        type: command === 'inspect' ? 'DdevRunnerStartError' : 'Error',
        code: 1,
      });
  },
);

it('starts newly created runtimes without inherited browser surcharges when the old runners are already gone', async () => {
  await startDdevRunner({ taskId: TASK, repoSubpath: 'owner/repo' });
  await startAppRunner({ taskId: TASK, repoSubpath: 'owner/repo', imageTag: 'fixture:image' });
  expect(h.down).toHaveBeenCalledWith(ddevRunnerName(TASK));
  expect(h.down).toHaveBeenCalledWith(appRunnerName(TASK));
});

it('stamps every runtime creator with the current install label', async () => {
  await startDdevRunner({ taskId: TASK, repoSubpath: 'owner/repo' });
  await startAppRunner({ taskId: TASK, repoSubpath: 'owner/repo', imageTag: 'fixture:image' });
  for (const repositoryId of [undefined, REPO]) {
    await startIdeRunner({
      taskId: repositoryId ? repoIdeSessionId(repositoryId) : TASK,
      repositoryId,
      workspaceSubpath: 'owner/repo',
      gitDataMounts: [],
      extVolume: 'rio-ext',
      udataVolume: 'rio-udata',
    });
  }
  const runs = h.calls.filter((args) => args[0] === 'run');
  expect(runs).toHaveLength(4);
  for (const args of runs) {
    const labelIndex = args.indexOf(`${INSTALL_LABEL}=${installId()}`);
    expect(labelIndex).toBeGreaterThan(0);
    expect(args[labelIndex - 1]).toBe('--label');
  }
});

it.each(['task', 'repository'])(
  'IDE discovery and idle-stop accept named legacy %s sessions and refuse foreign labels',
  async (kind) => {
    const session = kind === 'task' ? TASK : repoIdeSessionId(REPO);
    const name = ideRunnerName(session);
    for (const [label, known, owned] of [
      ['elsewhere', true, false],
      [undefined, false, true],
      [undefined, true, true],
      ['rio', false, true],
    ] as const) {
      h.containers.clear();
      h.task = kind === 'task' && known ? terminal : undefined;
      h.repository = kind === 'repository' && known ? { id: REPO } : undefined;
      const editor = container(label, true, IDE_RUNNER_LABEL);
      if (kind === 'repository') {
        delete editor.labels['haive.task.id'];
        editor.labels['haive.repo.id'] = REPO;
      }
      h.containers.set(name, editor);
      expect(await listIdeRunnerSessions()).toEqual(owned ? [session] : []);
      expect(await stopIdeRunner(session)).toBe(owned);
      expect(h.containers.has(name)).toBe(!owned);
    }
  },
);

it('repository deletion stops a named legacy editor before removing its user-data volume', async () => {
  const session = repoIdeSessionId(REPO);
  const name = ideRunnerName(session);
  h.repository = undefined;
  h.containers.set(name, {
    running: true,
    labels: { [IDE_RUNNER_LABEL]: '1', 'haive.repo.id': REPO },
  });
  h.volumeRemove.mockImplementation(async () => {
    expect(h.containers.has(name)).toBe(false);
    return { ok: true };
  });

  await killRepoIdeRunner(REPO);

  expect(h.calls).toContainEqual(['stop', '--time', '10', name]);
  expect(h.calls).toContainEqual(['rm', '-f', '-v', name]);
  expect(h.volumeRemove).toHaveBeenCalledWith(ideUserDataVolumeName(session));
});

it.each(['sweep', 'preempt', 'cleanup'])(
  'keeps DDEV with unreadable tables and an owed restore during %s',
  async (mode) => {
    h.task = { ...terminal, status: 'failed', repositoryId: REPO };
    h.restore.mockResolvedValue({ payload: { restored: false, snapshot: null } });
    h.containers.set('protected', container(installId(), mode !== 'sweep'));
    const instance = reaper();
    if (mode === 'sweep') await expect(instance.sweep()).resolves.toMatchObject({ reaped: 0 });
    if (mode === 'preempt') await expect(instance.reclaimOnePreemptible()).resolves.toBe(false);
    if (mode === 'cleanup') await expect(killTaskDdevRunners(TASK)).rejects.toThrow(/Rebuild DDEV/);
    expect(h.containers.has('protected')).toBe(true);
  },
);

it('can preempt an app runner even when the DDEV database is owed a restore', async () => {
  h.task = { ...terminal, status: 'failed', repositoryId: REPO };
  h.restore.mockResolvedValue({ payload: { restored: false, snapshot: 'saved' } });
  h.containers.set('protected', container(installId()));
  h.containers.set('app', container(installId(), true, APP_RUNNER_LABEL));
  await expect(reaper().reclaimOnePreemptible()).resolves.toBe(true);
  expect([...h.containers.keys()]).toEqual(['protected']);
});

it.each([
  ['cancelled', REPO, true],
  ['completed', REPO, true],
  ['failed', null, true],
  ['running', REPO, false],
] as const)(
  'checks task cleanup with tables, an owed restore and status %s (repository %s)',
  async (status, repositoryId, discard) => {
    h.task = { ...terminal, status, repositoryId };
    h.restore.mockResolvedValue({ payload: { restored: false, snapshot: 'saved' } });
    const runner = container(installId());
    runner.labels[RUNNER_SUBPATH_LABEL] = 'user/project';
    h.containers.set('runner', runner);
    if (discard) await expect(killTaskDdevRunners(TASK)).resolves.toBe(1);
    else await expect(killTaskDdevRunners(TASK)).rejects.toThrow(/Rebuild DDEV/);
    expect(h.containers.has('runner')).toBe(!discard);
    expect(h.calls.some((args) => args.at(-1)?.includes('information_schema.tables'))).toBe(
      !discard,
    );
  },
);

it.each(['sweep', 'preempt'])('can %s a cancelled task despite an owed restore', async (mode) => {
  h.task = { ...terminal, status: 'cancelled', repositoryId: REPO };
  h.restore.mockResolvedValue({ payload: { restored: false, snapshot: 'saved' } });
  h.containers.set('ended', container(installId()));
  if (mode === 'sweep') await expect(reaper().sweep()).resolves.toMatchObject({ reaped: 1 });
  else await expect(reaper().reclaimOnePreemptible()).resolves.toBe(true);
  expect(h.containers.has('ended')).toBe(false);
});

describe('runner name collision', () => {
  const other = '00000000-1000-4000-8000-000000000002';
  const workspace = 'owner/repo';
  it.each([
    ['DDEV ensure', ddevRunnerName, 'haive.ddev', () => ensureDdevStarted(other, workspace)],
    [
      'DDEV cold boot',
      ddevRunnerName,
      'haive.ddev',
      () => startDdevRunner({ taskId: other, repoSubpath: workspace }),
    ],
    [
      'snapshot restore',
      ddevRunnerName,
      'haive.ddev',
      () =>
        ddevSnapshotRestore(runnerHandleForTask(other, workspace), 'saved', async () => 'receipt'),
    ],
    [
      'app ensure',
      appRunnerName,
      APP_RUNNER_LABEL,
      () => ensureAppRunnerStarted(other, workspace, 'image'),
    ],
    [
      'app removal',
      appRunnerName,
      APP_RUNNER_LABEL,
      () =>
        retireAppRunner(other, async (remove) => {
          await remove();
          return true;
        }),
    ],
    ['editor idle reap', ideRunnerName, IDE_RUNNER_LABEL, () => stopIdeRunner(other)],
    [
      'editor replacement',
      ideRunnerName,
      IDE_RUNNER_LABEL,
      () =>
        startIdeRunner({
          taskId: other,
          workspaceSubpath: workspace,
          gitDataMounts: [],
          extVolume: 'ext',
          udataVolume: 'data',
        }),
    ],
  ] as const)(
    'refuses %s even with the same workspace and install',
    async (_operation, name, kind, run) => {
      expect(name(other)).toBe(name(TASK));
      const first = container(installId(), true, kind);
      first.labels[RUNNER_MOUNTS_LABEL] = RUNNER_MOUNTS_VERSION;
      first.labels[RUNNER_SUBPATH_LABEL] = workspace;
      h.containers.set(name(TASK), first);
      await expect(run()).rejects.toThrow(/runner name collision/i);
      expect(
        h.calls.filter(([verb]) => ['exec', 'stop', 'rm', 'run', 'cp'].includes(verb!)),
      ).toEqual([]);
      expect(h.containers.get(name(TASK))).toBe(first);
    },
  );

  it('refuses a missing task label', async () => {
    const first = container(installId(), false, IDE_RUNNER_LABEL);
    delete first.labels['haive.task.id'];
    h.containers.set(ideRunnerName(TASK), first);
    await expect(stopIdeRunner(other)).rejects.toThrow(/runner name collision/i);
    expect(h.containers.get(ideRunnerName(TASK))).toBe(first);
  });
});

it.each(['app', 'ddev', 'ide'] as const)(
  'does not expose a new %s runner to a foreign debug forward',
  async (kind) => {
    const { connectNewRunner } = await import('./runner-network.js');
    const other = '00000000-1000-4000-8000-000000000002';
    const peer = kind === 'ide' ? appRunnerName(TASK) : ideRunnerName(TASK);
    const first = container(
      installId(),
      true,
      kind === 'ide' ? APP_RUNNER_LABEL : IDE_RUNNER_LABEL,
    );
    h.containers.set(peer, first);
    vi.stubEnv('SANDBOX_NETWORK', 'sandbox');
    try {
      await expect(connectNewRunner(kind, other, 'new-id')).rejects.toThrow(
        /runner name collision/i,
      );
      expect(h.calls.filter(([verb]) => verb !== 'ps')).toEqual([['rm', '-f', '-v', 'new-id']]);
      expect(h.containers.get(peer)).toBe(first);
      if (kind === 'ide') expect(h.down).not.toHaveBeenCalled();
      else
        expect(h.down).toHaveBeenCalledExactlyOnceWith(
          kind === 'app' ? appRunnerName(other) : ddevRunnerName(other),
        );
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
