import { randomBytes } from 'node:crypto';
const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn, info: vi.fn() }) },
}));
vi.mock('./checkout-identity.js', async (original) => {
  const actual = await original<typeof import('./checkout-identity.js')>();
  return {
    ...actual,
    checkoutIdentity: async () => '1:2',
    runnerCheckoutMatches: (container: string, subpath: string, options = {}) =>
      actual.runnerCheckoutMatches(container, subpath, { ...options, identity: '1:2' }),
  };
});
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootFailureDetails, serializeBootError } from './boot-failure.js';
import { RUNNER_SUBPATH_LABEL, appRunnerName } from '@haive/shared';

// A stateful fake docker: a runner is running while it is in `containers`, an `rm` is logged only
// when it removes one, and a `run` is logged and then stops the test where a cold boot begins.
const h = vi.hoisted(() => {
  const state = {
    containers: new Map<string, Record<string, string>>(),
    calls: [] as string[],
    unreadableLabel: null as string | null,
    probeFailure: null as Error | null,
    injectionFailure: null as Error | null,
    launchFailure: null as Error | null,
    stopFailure: null as Error | null,
    failExistenceOnly: false,
    probeReads: 0,
    staleIdentity: false,
    held: false,
    argv: [] as string[][],
    access: false,
    bindings: new Map<string, string>(),
    unreadableBindings: false,
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const docker = async (_command: string, args: string[]) => {
    state.argv.push(args);
    const [verb, ...rest] = args;
    if (verb === 'ps') {
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      if (state.probeFailure && (!state.failExistenceOnly || ++state.probeReads > 1))
        throw state.probeFailure;
      return out(
        state.containers.has(name)
          ? `${state.failExistenceOnly ? 'exited' : 'running'}|${ID}|${TASK}`
          : '',
      );
    }
    if (verb === 'inspect') {
      if (rest.at(-1) !== ID) throw new Error('expected app container ID');
      const name = NAME;
      const labels = state.containers.get(name);
      if (!labels) throw new Error('missing');
      if (rest[0] !== '-f') return out('[{}]');
      const format = rest[1]!;
      if (format === '{{json .HostConfig.PortBindings}}') {
        if (state.unreadableBindings) throw new Error('docker inspect timed out');
        return out(`${state.bindings.get(name) ?? '{}'}\n`);
      }
      const label = /^\{\{index \.Config\.Labels "(.+)"\}\}$/.exec(format)?.[1];
      if (label === undefined) throw new Error(`fake docker: unhandled inspect format ${format}`);
      if (label === state.unreadableLabel) throw new Error('docker inspect timed out');
      return out(
        `${label === 'haive.checkout.identity' && h.state.staleIdentity ? '1:3' : (labels[label] ?? '')}\n`,
      );
    }
    if (verb === 'cp' && state.injectionFailure) throw state.injectionFailure;
    if (verb === 'exec') return out('HAIVE_UP\n');
    if (verb === 'stop' && state.stopFailure) throw state.stopFailure;
    if (verb === 'stop') return out('');
    if (verb === 'rm') {
      for (const id of rest.filter((arg) => !arg.startsWith('-'))) {
        if (id === ID && state.containers.delete(NAME)) state.calls.push(`rm ${NAME}`);
      }
      return out('');
    }
    if (verb === 'run') {
      state.calls.push(`run ${rest[rest.indexOf('--name') + 1]}`);
      if (state.injectionFailure) return out(ID);
      throw state.launchFailure ?? new Error('cold boot reached');
    }
    throw new Error(`fake docker: unhandled ${verb}`);
  };
  return { state, docker, down: vi.fn() };
});
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }) };
});
vi.mock('../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: async () => (h.state.held ? { status: 'running', deadAt: null } : null) },
      taskSteps: { findFirst: async () => (h.state.held ? { id: 'running-step' } : undefined) },
    },
  }),
}));
vi.mock('./_browser-access.js', () => ({
  resolveTaskDirectAccess: async () => h.state.access,
}));
vi.mock('./runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight',
  buildResourceLimitArgs: () => [],
  resolveRunnerCaps: async () => null,
  resolveRuntimeWeightMb: async () => 2048,
}));
vi.mock('./runtime-admission.js', async () => ({
  ...(await vi.importActual<typeof import('./runtime-admission.js')>('./runtime-admission.js')),
  acquireRuntimeSlot: async () => () => {},
  markBrowserDesktopDown: h.down,
}));
// Fixture subpaths name no tree on disk; the mounts have their own tests.
vi.mock('./runner-mounts.js', async (original) => ({
  ...(await original<typeof import('./runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
}));

import {
  ensureAppRunnerStarted,
  retireAppRunner,
  startAppRunner,
  waitForPortInRunner,
  withAppRunnerTurn,
} from './app-runner.js';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from './runner-mounts.js';
import { withRunnerReplacement, whileTaskRunnersBusy, RunnerWaitError } from './runner-activity.js';
import { RunnerProbeError } from './runner-probe.js';

const TASK = '00000000-0000-4000-8000-0000000000c1';
const SUBPATH = '00000000-0000-4000-8000-0000000000a1/00000000-0000-4000-8000-0000000000b1';
const NAME = appRunnerName(TASK);
const ID = 'app-container-id';
const CURRENT = { [RUNNER_MOUNTS_LABEL]: RUNNER_MOUNTS_VERSION };
const ensure = () => ensureAppRunnerStarted(TASK, SUBPATH, 'image:tag');
const releases: (() => void)[] = [];
/** A promise to hold something up with. A failed test must not leave a turn held for the next. */
const latch = () => {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  releases.push(release);
  return { done, release };
};
afterEach(() => releases.splice(0).forEach((release) => release()));
/** One turn of the event loop: whatever nothing holds up has run by then. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  h.state.containers.clear();
  h.state.calls.length = 0;
  h.state.argv.length = 0;
  h.state.staleIdentity = false;
  h.state.held = false;
  h.state.unreadableLabel = null;
  h.state.probeFailure = null;
  h.state.injectionFailure = null;
  h.state.launchFailure = null;
  h.state.stopFailure = null;
  h.state.failExistenceOnly = false;
  h.state.probeReads = 0;
  h.state.access = false;
  h.state.bindings.clear();
  h.state.unreadableBindings = false;
  h.down.mockClear();
});

it('clears the stale browser surcharge before starting a replacement app runner', async () => {
  h.state.containers.set(NAME, CURRENT);
  await expect(
    startAppRunner({ taskId: TASK, repoSubpath: SUBPATH, imageTag: 'image:tag' }),
  ).rejects.toThrow('cold boot reached');
  expect(h.state.calls).toEqual([`rm ${NAME}`, `run ${NAME}`]);
  expect(h.down).toHaveBeenCalledExactlyOnceWith(NAME);
});

it('logs only termination details when browser asset injection fails', async () => {
  const output = randomBytes(16).toString('hex');
  h.state.injectionFailure = Object.assign(new Error(output), { code: 23, stderr: output });
  warn.mockClear();
  await expect(ensure()).resolves.toMatchObject({ container: NAME });
  expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      taskId: TASK,
      container: NAME,
      name: 'Error',
      code: 23,
      exitCode: 23,
      reason: 'nonzero_exit',
    }),
    expect.stringContaining('browser asset injection'),
  );
});

it('identifies a failed stop before the replacement can start', async () => {
  h.state.containers.set(NAME, CURRENT);
  h.state.staleIdentity = true;
  h.state.stopFailure = Object.assign(new Error('private command'), {
    cmd: 'private command',
    code: 23,
  });
  const err = await ensure().catch((e: unknown) => e);
  expect(err).toBe(h.state.stopFailure);
  expect(bootFailureDetails(err)).toEqual({
    container: NAME,
    reason: 'nonzero_exit',
    exitCode: 23,
  });
});

it('identifies a timed out cold boot without exposing the command or its output', async () => {
  h.state.launchFailure = Object.assign(new Error('private command'), {
    cmd: 'private command',
    stderr: 'private stderr',
    killed: true,
    signal: 'SIGTERM',
    code: null,
  });
  const err = await ensure().catch((e: unknown) => e);
  expect(bootFailureDetails(err)).toEqual({
    container: NAME,
    reason: 'timed_out',
    signal: 'SIGTERM',
  });
  expect(serializeBootError(err)).toEqual({
    type: 'Error',
    reason: 'timed_out',
    signal: 'SIGTERM',
  });
});

it('explains a cold app-runner failure with a project-relative file and no host path', async () => {
  h.state.launchFailure = Object.assign(new Error('Command failed: docker run ...'), {
    stderr: `open /repos/${SUBPATH}/app.js:7 from /host/private`,
  });
  await expect(ensure()).rejects.toMatchObject({ bootSummary: 'open app.js:7 from [path]' });
});

describe('ensureAppRunnerStarted with a runner already running', () => {
  it('reuses the runner that mounts this workspace', async () => {
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });

    await expect(ensure()).resolves.toEqual({
      taskId: TASK,
      container: NAME,
      projectDir: `/repos/${SUBPATH}`,
    });

    expect(h.state.calls).toEqual([]);
  });

  it('keeps a runner whose workspace label cannot be read: what cannot be read is not another workspace', async () => {
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
    h.state.unreadableLabel = RUNNER_SUBPATH_LABEL;

    await expect(ensure()).resolves.toEqual({
      taskId: TASK,
      container: NAME,
      projectDir: `/repos/${SUBPATH}`,
    });

    expect(h.state.calls).toEqual([]);
  });

  it.each([
    ['another workspace', 'another-user/another-repository'],
    ['an empty label, a runner from before it existed', ''],
  ])('removes a runner holding %s, then cold boots', async (_holding, label) => {
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: label });

    await expect(ensure()).rejects.toThrow('cold boot reached');

    expect(h.state.calls).toEqual([`rm ${NAME}`, `run ${NAME}`]);
  });
});

// Both probes used to turn an infrastructure failure into permission to remove a live runner.
describe('app runner inspect failures', () => {
  it.each([
    [
      'daemon failure',
      Object.assign(new Error('daemon unavailable'), {
        code: 1,
        stderr: 'Cannot connect to the Docker daemon',
      }),
      false,
    ],
    ['spawn failure', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), false],
    [
      'timeout',
      Object.assign(new Error('inspect timed out'), { killed: true, signal: 'SIGTERM' }),
      false,
    ],
    ['existence failure after a stopped read', new Error('inspect unavailable'), true],
  ])('preserves the runner on %s and allows Retry', async (_label, error, existenceOnly) => {
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
    h.state.probeFailure = error;
    h.state.failExistenceOnly = existenceOnly;

    const errorRead = await ensure().catch((err: unknown) => err);
    expect(h.state.calls).toEqual([]);
    expect(errorRead).toBeInstanceOf(Error);
    expect((errorRead as Error).message).toMatch(/Cannot determine.*Retry/);
    expect(h.state.containers.has(NAME)).toBe(true);

    h.state.probeFailure = null;
    h.state.failExistenceOnly = false;
    h.state.probeReads = 0;
    await expect(ensure()).resolves.toEqual({
      taskId: TASK,
      container: NAME,
      projectDir: `/repos/${SUBPATH}`,
    });
  });

  it('creates a genuinely absent runner', async () => {
    await expect(ensure()).rejects.toThrow('cold boot reached');
    expect(h.state.calls).toEqual([`run ${NAME}`]);
  });
});

it('drops anonymous volumes when repairing an idle app runner mount', async () => {
  h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
  h.state.staleIdentity = true;
  await expect(ensure()).rejects.toThrow('cold boot reached');
  expect(h.state.argv).toContainEqual(['stop', '--time', '10', ID]);
  expect(h.state.argv).toContainEqual(['rm', '-v', ID]);
});

it('recovers a Retry-resolved workspace during a running task step', async () => {
  h.state.held = true;
  h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: 'user/previous-workspace' });
  await expect(ensure()).rejects.toThrow('cold boot reached');
  expect(h.state.calls).toEqual([`rm ${NAME}`, `run ${NAME}`]);
});

it('keeps a running app when its checkout identity label is unreadable', async () => {
  h.state.held = true;
  h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
  h.state.unreadableLabel = 'haive.checkout.identity';
  await expect(ensure()).resolves.toEqual({
    taskId: TASK,
    container: NAME,
    projectDir: `/repos/${SUBPATH}`,
  });
  expect(h.state.calls).toEqual([]);
});

// Ports are fixed when a runner is created, so a changed browser-access setting can only be applied
// by replacing the runner, as the DDEV runner does.
describe('a running app runner against the browser-access setting', () => {
  const PUBLISHED = JSON.stringify({ '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
  const running = (bindings: string) => {
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
    h.state.bindings.set(NAME, bindings);
  };
  const ensurePort = (port?: number) => ensureAppRunnerStarted(TASK, SUBPATH, 'image:tag', port);
  const published = () => {
    const run = h.state.argv.find((args) => args[0] === 'run') ?? [];
    return run.filter((_, i) => run[i - 1] === '-p');
  };

  it.each([
    ['access is off and it publishes its port', false, PUBLISHED, 3000, []],
    [
      'access is off and it publishes a port no caller asked about',
      false,
      PUBLISHED,
      undefined,
      [],
    ],
    ['access is on and it publishes nothing', true, '{}', 3000, ['127.0.0.1::3000']],
    ['access is on and the app moved to another port', true, PUBLISHED, 4000, ['127.0.0.1::4000']],
  ])('replaces it when %s', async (_why, access, bindings, port, flags) => {
    h.state.access = access;
    running(bindings);

    await expect(ensurePort(port)).rejects.toThrow('cold boot reached');

    expect(h.state.calls).toEqual([`rm ${NAME}`, `run ${NAME}`]);
    expect(published()).toEqual(flags);
    // The new runner has no desktop yet, so the old one's RAM surcharge goes with it.
    expect(h.down).toHaveBeenCalledExactlyOnceWith(NAME);
  });

  it.each([
    ['access is off and nothing is published', false, '{}', 3000],
    ['access is off and docker reports no bindings at all', false, 'null', 3000],
    ['access is on and the app port is published', true, PUBLISHED, 3000],
    ['access is on and no app port is known', true, '{}', undefined],
  ])('keeps it when %s', async (_why, access, bindings, port) => {
    h.state.access = access;
    running(bindings);

    await expect(ensurePort(port)).resolves.toEqual({
      taskId: TASK,
      container: NAME,
      projectDir: `/repos/${SUBPATH}`,
    });

    expect(h.state.calls).toEqual([]);
    expect(h.down).not.toHaveBeenCalled();
  });

  it('keeps a publishing runner that a removal guard refuses', async () => {
    running(PUBLISHED);
    const removalGuard = vi.fn(async () => false);

    await expect(
      ensureAppRunnerStarted(TASK, SUBPATH, 'image:tag', 3000, { removalGuard }),
    ).resolves.toEqual({ taskId: TASK, container: NAME, projectDir: `/repos/${SUBPATH}` });

    expect(removalGuard).toHaveBeenCalledTimes(1);
    expect(h.state.calls).toEqual([]);
    expect(h.down).not.toHaveBeenCalled();
  });

  // The access queue's replacement and an install and launch share one turn.
  it('asks to remove the runner only once an install and launch are done with it', async () => {
    running(PUBLISHED);
    const work = latch();
    const installing = withAppRunnerTurn(NAME, () => work.done);
    const removalGuard = vi.fn(async () => false);
    const ensuring = ensureAppRunnerStarted(TASK, SUBPATH, 'image:tag', 3000, { removalGuard });
    await tick();

    expect(removalGuard).not.toHaveBeenCalled();

    work.release();
    await Promise.all([installing, ensuring]);
    expect(removalGuard).toHaveBeenCalledTimes(1);
  });

  it('keeps it and fails the ensure when its published ports cannot be read', async () => {
    running(PUBLISHED);
    h.state.unreadableBindings = true;

    await expect(ensurePort(3000)).rejects.toBeInstanceOf(RunnerProbeError);

    expect(h.state.calls).toEqual([]);
    expect(h.state.containers.has(NAME)).toBe(true);
  });
});

// A runner no step is about to use is removed rather than replaced: the next ensure creates it.
describe('retiring an app runner', () => {
  const PUBLISHED = JSON.stringify({ '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
  const guard = async (remove: () => Promise<void>) => {
    await remove();
    return true;
  };
  /** A guard that holds the removal until `release`, then removes or fails. */
  const held = (fail?: Error) => {
    const { done, release } = latch();
    const wait = async (remove: () => Promise<void>) => {
      await done;
      if (fail) throw fail;
      await remove();
      return true;
    };
    return { wait, release };
  };
  const present = () =>
    h.state.containers.set(NAME, { ...CURRENT, [RUNNER_SUBPATH_LABEL]: SUBPATH });
  const settled = (p: Promise<unknown>) => {
    const seen = { done: false };
    void p.then(
      () => (seen.done = true),
      () => (seen.done = true),
    );
    return seen;
  };

  it('removes it with its desktop surcharge and creates nothing', async () => {
    present();

    await expect(retireAppRunner(TASK, guard)).resolves.toBe(true);

    expect(h.state.calls).toEqual([`rm ${NAME}`]);
    expect(h.down).toHaveBeenCalledExactlyOnceWith(NAME);
  });

  it('keeps it when the guard refuses', async () => {
    present();

    await expect(retireAppRunner(TASK, async () => false)).resolves.toBe(false);

    expect(h.state.calls).toEqual([]);
    expect(h.down).not.toHaveBeenCalled();
  });

  it('keeps it while an ensure is bringing it up', async () => {
    present();
    h.state.bindings.set(NAME, PUBLISHED);
    const replacing = held();
    const ensuring = ensureAppRunnerStarted(TASK, SUBPATH, 'image:tag', 3000, {
      removalGuard: replacing.wait,
    });

    await expect(retireAppRunner(TASK, guard)).resolves.toBe(false);

    expect(h.state.calls).toEqual([]);
    replacing.release();
    await expect(ensuring).rejects.toThrow('cold boot reached');
  });

  it('keeps it while an install and launch holds its turn', async () => {
    present();
    const work = latch();
    const installing = withAppRunnerTurn(NAME, () => work.done);

    await expect(retireAppRunner(TASK, guard)).resolves.toBe(false);

    expect(h.state.calls).toEqual([]);
    work.release();
    await installing;
  });

  it('lets no install and launch into it while it is being removed', async () => {
    present();
    const retiring = held();
    const retired = retireAppRunner(TASK, retiring.wait);
    const found: boolean[] = [];
    const installing = withAppRunnerTurn(NAME, async () => {
      found.push(h.state.containers.has(NAME));
    });
    await tick();

    expect(found).toEqual([]);

    retiring.release();
    await Promise.all([retired, installing]);
    expect(found).toEqual([false]);
  });

  it('makes an ensure that arrives meanwhile create its own', async () => {
    present();
    const retiring = held();
    const retired = retireAppRunner(TASK, retiring.wait);
    const ensuring = ensure();
    const seen = settled(ensuring);
    await tick();

    expect(seen.done).toBe(false);

    retiring.release();
    await expect(retired).resolves.toBe(true);
    await expect(ensuring).rejects.toThrow('cold boot reached');
    expect(h.state.calls).toEqual([`rm ${NAME}`, `run ${NAME}`]);
  });

  it('does not fail a waiting ensure when the removal fails', async () => {
    present();
    const retiring = held(new Error('daemon busy'));
    const retired = retireAppRunner(TASK, retiring.wait);
    const ensuring = ensure();
    retiring.release();

    await expect(retired).rejects.toThrow('daemon busy');
    await expect(ensuring).resolves.toEqual({
      taskId: TASK,
      container: NAME,
      projectDir: `/repos/${SUBPATH}`,
    });
  });
});

describe('probing the app in the runner', () => {
  // A dev server that answers 401 or 404 still holds the port: only a silent port needs a launch.
  it('takes any HTTP status as an answer only when asked to', async () => {
    h.state.containers.set(NAME, CURRENT);
    const handle = { taskId: TASK, container: NAME, projectDir: `/repos/${SUBPATH}` };

    await waitForPortInRunner(handle, 3000, 0);
    await waitForPortInRunner(handle, 3000, 0, { anyStatus: true });

    const [strict, any] = h.state.argv
      .filter((args) => args[0] === 'exec')
      .map((args) => args.at(-1));
    expect(strict).toContain('curl -fsS -o /dev/null "http://localhost:3000"');
    expect(any).toContain('curl -sS -o /dev/null "http://localhost:3000"');
  });
});

it('fences CLI pickup on recovery of a missing app runner without a removal', async () => {
  const creating = latch();
  const failed = latch();
  const boot = withRunnerReplacement(TASK, async () => {
    await expect(ensure()).rejects.toThrow('cold boot reached');
    creating.release();
    await failed.done;
    return false;
  });
  await Promise.race([creating.done, boot]);
  const run = vi.fn(async () => {});
  const pickup = whileTaskRunnersBusy(TASK, run);
  failed.release();
  await expect(pickup).rejects.toBeInstanceOf(RunnerWaitError);
  await boot;
  expect(run).not.toHaveBeenCalled();
});
