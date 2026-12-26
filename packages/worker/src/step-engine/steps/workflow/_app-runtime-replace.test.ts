import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A fake docker where each container has its own filesystem (the install marker), its app port and
// what ran in it, and where removing one kills the exec running in it.
const h = vi.hoisted(() => {
  interface Box {
    labels: Record<string, string>;
    published: string[];
    installed: boolean;
    up: boolean;
    ran: string[];
  }
  const state = {
    boxes: new Map<string, Box>(),
    access: false,
    /** Holds installs until released. */
    hold: null as Promise<void> | null,
    /** Called as an install starts. */
    onInstall: null as (() => void) | null,
    installFails: false,
  };
  const out = (stdout = '') => ({ stdout, stderr: '' });
  const exit = (code: number) => Object.assign(new Error(`exit ${code}`), { code });
  const box = (name: string) => {
    const found = state.boxes.get(name);
    if (!found) throw exit(1);
    return found;
  };
  const run = async (name: string, command: string) => {
    const target = box(name);
    if (command.startsWith('curl')) return out(target.up ? 'HAIVE_UP\n' : '');
    if (command.startsWith('test -f')) return out(target.installed ? 'HAIVE_INSTALLED\n' : '');
    if (command.startsWith('touch ')) {
      target.installed = true;
      return out();
    }
    if (command.includes('nohup')) {
      target.ran.push('boot');
      target.up = target.installed;
      return out();
    }
    if (command.endsWith('&& npm ci')) {
      target.ran.push('install');
      state.onInstall?.();
      await state.hold;
      if (state.boxes.get(name) !== target) throw exit(137);
      if (state.installFails) throw exit(1);
      return out('added 1 package');
    }
    if (command.startsWith('cat /tmp/haive-app.log')) return out();
    throw new Error(`fake docker: unhandled ${command}`);
  };
  const docker = async (_file: string, args: string[]) => {
    const [verb, ...rest] = args;
    const last = rest[rest.length - 1]!;
    if (verb === 'ps') {
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      return out(
        state.boxes.has(name) ? `running|${name}|${box(name).labels['haive.task.id']}` : '',
      );
    }
    if (verb === 'inspect') {
      const format = rest[1]!;
      if (format.includes('PortBindings')) {
        return out(JSON.stringify(Object.fromEntries(box(last).published.map((p) => [p, []]))));
      }
      const label = /"(.+)"/.exec(format)![1]!;
      return out(`${box(last).labels[label] ?? ''}\n`);
    }
    if (verb === 'run') {
      const labels: Record<string, string> = {};
      const published: string[] = [];
      rest.forEach((arg, i) => {
        if (rest[i - 1] === '--label') labels[arg.split('=')[0]!] = arg.slice(arg.indexOf('=') + 1);
        if (rest[i - 1] === '-p') published.push(`${arg.split(':').at(-1)}/tcp`);
      });
      const name = rest[rest.indexOf('--name') + 1]!;
      state.boxes.set(name, { labels, published, installed: false, up: false, ran: [] });
      return out(name);
    }
    if (verb === 'rm') {
      for (const name of rest.filter((arg) => !arg.startsWith('-'))) state.boxes.delete(name);
      return out();
    }
    if (verb === 'stop' || verb === 'cp' || verb === 'network') return out();
    // `exec <name> bash -lc <command>`; the asset injection's mkdir and chmod answer empty.
    if (verb === 'exec') return rest[1] === 'bash' ? run(rest[0]!, last) : out();
    throw new Error(`fake docker: unhandled ${verb}`);
  };
  return { state, docker };
});
vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util');
  return {
    ...(await original<typeof import('node:child_process')>()),
    execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }),
  };
});
vi.mock('../../../db.js', () => ({
  getDb: () => ({
    query: {
      tasks: { findFirst: async () => null },
      taskSteps: { findFirst: async () => undefined },
    },
  }),
}));
vi.mock('../../../sandbox/_browser-access.js', () => ({
  resolveTaskDirectAccess: async () => h.state.access,
}));
vi.mock('../../../sandbox/checkout-identity.js', () => ({
  CHECKOUT_IDENTITY_LABEL: 'haive.checkout.identity',
  checkoutIdentity: async () => '1:2',
  runnerCheckoutMatches: async () => true,
}));
vi.mock('../../../sandbox/runtime-caps.js', () => ({
  RUNTIME_WEIGHT_LABEL: 'haive.runtime.weight',
  buildResourceLimitArgs: () => [],
  resolveRunnerCaps: async () => null,
  resolveRuntimeWeightMb: async () => 2048,
}));
vi.mock('../../../sandbox/runtime-admission.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/runtime-admission.js')>()),
  acquireRuntimeSlot: async () => () => {},
}));
vi.mock('../../../sandbox/runner-mounts.js', async (original) => ({
  ...(await original<typeof import('../../../sandbox/runner-mounts.js')>()),
  buildRunnerRepoMounts: async () => [],
}));
vi.mock('./_task-meta.js', async (original) => ({
  ...(await original<typeof import('./_task-meta.js')>()),
  resolveDdevWorkspace: async () => ({ workspace: '/nonexistent', repoSubpath: 'u/r' }),
  loadAppBootOutput: async () => ({
    booted: true,
    skipped: false,
    containerized: true,
    runtimeContainer: 'app',
    port: 3000,
    bootCommand: 'npm run dev',
    installCommand: 'npm ci',
    appUrl: 'http://localhost:3000',
  }),
}));
vi.mock('../env-replicate/_shared.js', async (original) => ({
  ...(await original<typeof import('../env-replicate/_shared.js')>()),
  getTaskEnvTemplate: async () => ({ status: 'ready', imageTag: 'img:tag' }),
}));

import { RUNNER_SUBPATH_LABEL, appRunnerName } from '@haive/shared';
import { appRunnerHandleForTask } from '../../../sandbox/app-runner.js';
import { RUNNER_MOUNTS_LABEL, RUNNER_MOUNTS_VERSION } from '../../../sandbox/runner-mounts.js';
import { TaskCancelledError } from '../../step-definition.js';
import { ensureAppServing, relaunchAppIfDown } from './_app-runtime.js';

const TASK = '00000000-0000-4000-8000-0000000000c1';
const NAME = appRunnerName(TASK);
const ctx = {
  db: {} as never,
  taskId: TASK,
  repoPath: '/nonexistent',
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as never;

/** Runs the faked clock until `work` settles: the port probes wait on faked timers between reads of
 *  the workspace, which are real. */
async function drive<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  const mark = () => void (settled = true);
  work.then(mark, mark);
  while (!settled) await vi.advanceTimersByTimeAsync(500);
  return work;
}

beforeEach(() => {
  h.state.boxes.clear();
  h.state.access = false;
  h.state.hold = null;
  h.state.onInstall = null;
  h.state.installFails = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => vi.useRealTimers());

/** A reusable runner with nothing installed, and installs held until `release` is called.
 *  `installing` settles as the first one starts. */
function runnerWithHeldInstalls() {
  const before = {
    labels: {
      'haive.task.id': TASK,
      [RUNNER_SUBPATH_LABEL]: 'u/r',
      [RUNNER_MOUNTS_LABEL]: RUNNER_MOUNTS_VERSION,
    },
    published: [],
    installed: false,
    up: false,
    ran: [] as string[],
  };
  h.state.boxes.set(NAME, before);
  let release!: () => void;
  h.state.hold = new Promise<void>((resolve) => (release = resolve));
  const installing = new Promise<void>((resolve) => (h.state.onInstall = resolve));
  return { before, release, installing };
}

/** An ensure whose `queued` settles once it has asked for the runner and waits for its turn. */
function queuedEnsure(extra: object = {}) {
  let asked!: () => void;
  const asking = new Promise<void>((resolve) => (asked = resolve));
  const done = ensureAppServing({
    ...(ctx as object),
    ...extra,
    emitProgress: async () => asked(),
  } as never);
  // It reports progress just before it asks; one more turn of the loop and it has.
  const queued = drive(asking).then(() => vi.advanceTimersByTimeAsync(0));
  return { done, queued };
}

describe('a runner replaced while the app is being relaunched in it', () => {
  it('ends with the app installed and launched in the replacement', async () => {
    const { before, release, installing } = runnerWithHeldInstalls();

    const gate = ensureAppServing(ctx);
    await drive(installing);
    // An administrator switches access on, and an open panel asks for another ensure.
    h.state.access = true;
    const panel = queuedEnsure();
    await panel.queued;
    h.state.hold = null;
    release();
    await drive(Promise.all([gate, panel.done]));

    const after = h.state.boxes.get(NAME)!;
    expect(after).not.toBe(before);
    expect(after.published).toEqual(['3000/tcp']);
    expect(after.ran).toEqual(['install', 'boot']);
    expect(after.up).toBe(true);
  });

  it('is not replaced for a caller stopped while it waited', async () => {
    const { before, release, installing } = runnerWithHeldInstalls();
    const gate = ensureAppServing(ctx);
    await drive(installing);
    h.state.access = true;
    const stop = new AbortController();
    const panel = queuedEnsure({ signal: stop.signal });
    const outcome = panel.done.then(
      () => null,
      (err: unknown) => err,
    );
    await panel.queued;
    stop.abort();
    h.state.hold = null;
    release();
    const [, err] = await drive(Promise.all([gate, outcome]));

    expect(err).toBeInstanceOf(TaskCancelledError);
    expect(h.state.boxes.get(NAME)).toBe(before);
  });

  it('launches nothing for a caller stopped during the install', async () => {
    const { before, release, installing } = runnerWithHeldInstalls();
    const stop = new AbortController();
    const outcome = ensureAppServing({ ...(ctx as object), signal: stop.signal } as never).then(
      () => null,
      (err: unknown) => err,
    );
    await drive(installing);
    stop.abort();
    release();

    expect(await drive(outcome)).toBeInstanceOf(TaskCancelledError);
    expect(before.ran).toEqual(['install']);
  });

  it('launches nothing for a caller that no longer wants it after the install', async () => {
    const { before, release, installing } = runnerWithHeldInstalls();
    let wanted = true;
    const relaunched = relaunchAppIfDown(
      { ...(ctx as object), launchStillWanted: async () => wanted } as never,
      appRunnerHandleForTask(TASK, 'u/r'),
      { port: 3000, bootCommand: 'npm run dev', installCommand: 'npm ci' },
    );
    await drive(installing);
    wanted = false;
    release();
    await drive(relaunched);

    expect(before.ran).toEqual(['install']);
  });

  it('installs nothing for a caller stopped while it waited for the runner', async () => {
    const { before, release, installing } = runnerWithHeldInstalls();
    h.state.installFails = true;
    const handle = appRunnerHandleForTask(TASK, 'u/r');
    const app = { port: 3000, bootCommand: 'npm run dev', installCommand: 'npm ci' };
    const first = relaunchAppIfDown(ctx, handle, app);
    await drive(installing);
    const stop = new AbortController();
    const second = relaunchAppIfDown(
      { ...(ctx as object), signal: stop.signal } as never,
      handle,
      app,
    ).then(
      () => null,
      (err: unknown) => err,
    );
    stop.abort();
    release();
    const [, err] = await drive(Promise.all([first, second]));

    expect(err).toBeInstanceOf(TaskCancelledError);
    expect(before.ran).toEqual(['install', 'boot']);
  });
});
