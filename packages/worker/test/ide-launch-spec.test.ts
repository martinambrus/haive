import { randomBytes } from 'node:crypto';
const warn = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn, info: vi.fn() }) },
}));
import { interactiveCheckouts } from '../src/repo/interactive-checkout.js';
vi.mock('../src/sandbox/checkout-identity.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/checkout-identity.js')>()),
  CHECKOUT_IDENTITY_LABEL: 'haive.checkout.identity',
  checkoutIdentity: async () => '1:2',
}));
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  CODE_SERVER_IMAGE,
  appRunnerName,
  ddevRunnerName,
  IDE_IDLE_GRACE_MS,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  ideRunnerName,
  ideUserDataVolumeName,
  ideSessionKey,
  repoIdeSessionId,
} from '@haive/shared';

interface FakeContainer {
  running: boolean;
  labels: Record<string, string>;
}

// A stateful fake docker and a Map-backed fake Redis write ONE ordered call log, so a test can say
// what happened in which order. An `rm` is logged only when it removes a container that exists
// (`rm -f` of a missing name does nothing); every Redis call is logged, and so is every `pull`. The
// image is on the host unless a test says it is not: `docker run` then pulls it itself, and fails
// when `pullFails` says the host cannot.
const h = vi.hoisted(() => {
  const state = {
    containers: new Map<string, FakeContainer>(),
    registry: new Map<string, Record<string, string>>(),
    calls: [] as string[],
    runs: [] as string[][],
    execs: [] as string[][],
    pullTimeouts: [] as (number | undefined)[],
    registryRejects: false,
    runFails: false,
    stopFails: false,
    removal: 'ok' as 'ok' | 'failed' | 'raced',
    imagePresent: true,
    pullFails: false,
    prepFails: false,
    debugFailure: null as Error | null,
    beforeRun: undefined as undefined | (() => Promise<void>),
    unreadableLabel: null as string | null,
    probeFailure: null as Error | null,
    failExistenceOnly: false,
    probeReads: 0,
    probeTarget: null as string | null,
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const docker = async (_command: string, args: string[], options?: { timeout?: number }) => {
    const [verb, ...rest] = args;
    if (verb === 'image' && rest[0] === 'inspect') {
      if (!state.imagePresent) throw new Error(`Error: No such image: ${rest[rest.length - 1]}`);
      return out('[{}]');
    }
    if (verb === 'pull') {
      state.calls.push(`pull ${rest[rest.length - 1]}`);
      state.pullTimeouts.push(options?.timeout);
      if (state.pullFails) throw new Error('docker pull failed: the registry is unreachable');
      state.imagePresent = true;
      return out('');
    }
    if (verb === 'ps') {
      const taskFilter = rest.find((arg) => arg.startsWith('label=haive.task.id='));
      if (taskFilter) {
        const id = taskFilter.slice('label=haive.task.id='.length);
        const name = ideRunnerName(id);
        const container = state.containers.get(name);
        return out(
          container?.labels['haive.task.id'] === id
            ? `${name}\t${container.labels[INSTALL_LABEL]}`
            : '',
        );
      }
      const name = rest[rest.indexOf('--filter') + 1]!.slice('name=^/'.length, -1);
      if (
        state.probeFailure &&
        (!state.probeTarget || state.probeTarget === name) &&
        (!state.failExistenceOnly || ++state.probeReads > 1)
      )
        throw state.probeFailure;
      const container = state.containers.get(name);
      return out(
        container
          ? `${container.running ? 'running' : 'exited'}|${name}|${container.labels['haive.repo.id'] ?? container.labels['haive.task.id']}`
          : '',
      );
    }
    if (verb === 'inspect') {
      const name = rest[rest.length - 1]!;
      const container = state.containers.get(name);
      if (!container) throw new Error('missing');
      if (rest[0] !== '-f') return out('[{}]');
      const format = rest[1]!;
      if (format === '{{.Created}}') return out('2026-11-27T10:00:00Z');
      const label = /^\{\{index \.Config\.Labels "(.+)"\}\}$/.exec(format)?.[1];
      if (label === undefined) throw new Error(`fake docker: unhandled inspect format ${format}`);
      if (label === state.unreadableLabel) throw new Error('docker inspect timed out');
      return out(`${container.labels[label] ?? ''}\n`);
    }
    if (verb === 'stop') {
      if (state.stopFails) throw new Error('stop timed out');
      state.calls.push(`stop ${rest[rest.length - 1]}`);
      const container = state.containers.get(rest[rest.length - 1]!);
      if (container) container.running = false;
      return out('');
    }
    if (verb === 'rm') {
      if (state.removal === 'failed') throw new Error('removal timed out');
      for (const name of rest.filter((arg) => !arg.startsWith('-'))) {
        if (state.containers.delete(name)) state.calls.push(`rm ${name}`);
        if (state.removal === 'raced') throw new Error('No such container');
      }
      return out('');
    }
    if (verb === 'run' && rest[0] === '-d') {
      await state.beforeRun?.();
      if (!state.imagePresent) {
        if (state.pullFails) throw new Error('docker run failed: the image cannot be pulled');
        state.imagePresent = true;
      }
      const labels: Record<string, string> = {};
      let name = '';
      rest.forEach((arg, index) => {
        if (rest[index - 1] === '--name') name = arg;
        if (rest[index - 1] === '--label') {
          labels[arg.slice(0, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1);
        }
      });
      state.containers.set(name, { running: true, labels });
      state.calls.push(`run ${name}`);
      state.runs.push(args);
      // The container exists by now: a docker that times out after creating it.
      if (state.runFails) throw new Error('docker run timed out');
      return out('container-id\n');
    }
    // A readiness probe or an install: kept apart from `calls`, which `mutations()` reads.
    if (verb === 'exec') {
      state.execs.push(args);
      if (state.debugFailure && (args.includes('--install-extension') || args.includes('-d')))
        throw state.debugFailure;
    }
    return out('{"status":"alive"}');
  };
  const redis = {
    hgetall: async (key: string) => {
      state.calls.push(`hgetall ${key}`);
      if (state.registryRejects) throw new Error('redis is down');
      return { ...state.registry.get(key) };
    },
    hset: async (key: string, field: string, value: string) => {
      state.calls.push(`hset ${key}`);
      state.registry.set(key, { ...state.registry.get(key), [field]: value });
      return 1;
    },
    del: async (key: string) => {
      state.calls.push(`del ${key}`);
      return state.registry.delete(key) ? 1 : 0;
    },
  };
  return { state, docker: vi.fn(docker), redis };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }) };
});
vi.mock('../src/redis.js', () => ({ getRedis: () => h.redis, getBullRedis: vi.fn() }));
vi.mock('../src/sandbox/sandbox-core-image.js', () => ({ ensureSandboxCoreImage: async () => {} }));
vi.mock('../src/queues/cli-exec/gitfile-mask.js', () => ({
  repoGitDataBoundary: async () => ({ mounts: [], masks: [] }),
}));
vi.mock('../src/queues/cli-exec/worktrees-boundary.js', () => ({
  worktreesBoundary: async () => [],
}));
vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    volumeExists: async () => true,
    volumeRemove: vi.fn(async (name: string) => {
      h.state.calls.push(`volume rm ${name}`);
      return { ok: true, stderr: '' };
    }),
    // The volume prep helper run.
    run: async () =>
      h.state.prepFails
        ? { exitCode: 1, stdout: '', stderr: 'volume prep failed' }
        : { exitCode: 0, stdout: '', stderr: '' },
  },
}));

import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { IDE_MOUNTS_LABEL, mountsIdentity } from '../src/sandbox/runner-mounts.js';
import { RunnerProbeError } from '../src/sandbox/runner-probe.js';
import {
  ensureIdeRunnerStarted,
  ensureRepoIdeRunnerStarted,
  stopIdeRunner,
  killRepoIdeRunner,
  killTaskIdeContainers,
} from '../src/sandbox/ide-runner.js';

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const DEBUG_TASK = '00000001-0000-4000-8000-0000000000c2';
const SUBPATH = `${USER}/${REPO}`;
const SPEC_LABEL = 'haive.ide.spec';
const OLDER_IMAGE = 'codercom/code-server:4.0.0';

const fake = createFakeDb({
  repositories: schema.repositories,
  tasks: schema.tasks,
  taskSteps: schema.taskSteps,
});
fake.insert(schema.repositories, {
  id: REPO,
  userId: USER,
  source: 'git_url',
  status: 'ready',
  storagePath: `/var/lib/haive/repos/${SUBPATH}`,
});
fake.insert(schema.tasks, { id: TASK, userId: USER, repositoryId: REPO, type: 'workflow' });
fake.insert(schema.tasks, {
  id: DEBUG_TASK,
  userId: USER,
  repositoryId: REPO,
  type: 'workflow',
  debugMode: true,
});
const db = fake.db as unknown as Database;

interface Editor {
  /** The session id: the task id, or `repo-<id>` for a repository editor. */
  session: string;
  ensure: () => Promise<{ container: string } | null>;
}
const repositoryEditor: Editor = {
  session: repoIdeSessionId(REPO),
  ensure: () => ensureRepoIdeRunnerStarted(db, REPO, USER, '{}'),
};
const taskEditor: Editor = {
  session: TASK,
  ensure: () => ensureIdeRunnerStarted(db, TASK, USER, '{}'),
};

/** What follows the image in a `docker run` argv: the code-server flags the container runs with. */
const specOf = (args: string[]) => args.slice(args.indexOf(CODE_SERVER_IMAGE)).join(' ');

// The spec the code under test launches with today, read off a fresh boot's own argv, so no
// flag list is repeated here.
let SPEC = '';
beforeAll(async () => {
  await repositoryEditor.ensure();
  const args = h.state.runs[0]!;
  expect(args.indexOf(CODE_SERVER_IMAGE)).toBeGreaterThan(-1);
  SPEC = specOf(args);
});

beforeEach(() => {
  h.docker.mockClear();
  h.state.containers.clear();
  h.state.registry.clear();
  h.state.calls.length = 0;
  h.state.runs.length = 0;
  h.state.execs.length = 0;
  h.state.pullTimeouts.length = 0;
  h.state.registryRejects = false;
  h.state.runFails = false;
  h.state.stopFails = false;
  h.state.removal = 'ok';
  h.state.imagePresent = true;
  h.state.pullFails = false;
  h.state.debugFailure = null;
  h.state.prepFails = false;
  h.state.beforeRun = undefined;
  h.state.unreadableLabel = null;
  h.state.probeFailure = null;
  h.state.failExistenceOnly = false;
  h.state.probeReads = 0;
  h.state.probeTarget = null;
});

/** A running container for the editor, mounting the right workspace unless `labels` say otherwise. */
const seed = (editor: Editor, labels: Record<string, string>) =>
  h.state.containers.set(ideRunnerName(editor.session), {
    running: true,
    labels: {
      ...(editor.session.startsWith('repo-')
        ? { 'haive.repo.id': REPO }
        : { 'haive.task.id': editor.session }),
      'haive.checkout.identity': '1:2',
      [RUNNER_SUBPATH_LABEL]: SUBPATH,
      [IDE_MOUNTS_LABEL]: mountsIdentity({ mounts: [], masks: [] }),
      ...labels,
    },
  });

/** Everything that changed state: container removals and launches, registry deletions. */
const mutations = () => h.state.calls.filter((call) => !call.startsWith('hgetall '));

const differing = (spec: string): Record<string, string> => {
  expect(spec).not.toBe(SPEC);
  return { [SPEC_LABEL]: spec };
};
const staleLaunches: [string, () => Record<string, string>][] = [
  ['no spec label', () => ({})],
  [
    'a spec label naming an older image',
    () => differing(SPEC.replace(CODE_SERVER_IMAGE, OLDER_IMAGE)),
  ],
  ['the current image with other flags', () => differing(SPEC.replace(' --disable-proxy', ''))],
];

const pastGrace = () => String(Date.now() - IDE_IDLE_GRACE_MS - 1000);
const idleRegistries: [string, (key: string) => void][] = [
  ['no registry hash', () => {}],
  [
    'refcount 0 and lastSeenAt past the grace',
    (key) => h.state.registry.set(key, { refcount: '0', lastSeenAt: pastGrace() }),
  ],
];
const heldRegistries: [string, (key: string) => void][] = [
  [
    'refcount 1 and lastSeenAt past the grace',
    (key) => h.state.registry.set(key, { refcount: '1', lastSeenAt: pastGrace() }),
  ],
  [
    'refcount 0 and lastSeenAt 60 s ago',
    (key) => h.state.registry.set(key, { refcount: '0', lastSeenAt: String(Date.now() - 60_000) }),
  ],
  [
    'a registry Redis cannot read',
    () => {
      h.state.registryRejects = true;
    },
  ],
];

describe.each(staleLaunches)('a running editor with %s', (_launch, labels) => {
  const { session, ensure } = repositoryEditor;
  const key = ideSessionKey(session);
  const name = ideRunnerName(session);

  it.each(idleRegistries)('is replaced once idle: %s', async (_registry, arrange) => {
    seed(repositoryEditor, labels());
    arrange(key);
    const before = Date.now();

    expect(await ensure()).toEqual({ container: name });

    // The session registered (never deleted), then one removal right before the one launch.
    expect(mutations()).toEqual([`hset ${key}`, `rm ${name}`, `run ${name}`]);
    expect(h.state.containers.get(name)?.labels[SPEC_LABEL]).toBe(SPEC);
    expect(Number(h.state.registry.get(key)?.lastSeenAt)).toBeGreaterThanOrEqual(before);
  });

  it.each(heldRegistries)('is kept while in use: %s', async (_registry, arrange) => {
    const launched = labels();
    seed(repositoryEditor, launched);
    arrange(key);

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([]);
    expect(h.state.containers.get(name)?.labels).toEqual({
      'haive.repo.id': REPO,
      'haive.checkout.identity': '1:2',
      [RUNNER_SUBPATH_LABEL]: SUBPATH,
      [IDE_MOUNTS_LABEL]: mountsIdentity({ mounts: [], masks: [] }),
      ...launched,
    });
  });
});

// A replacement removes the running editor before it launches the new one, so the image it launches
// has to be on the host first: a host that cannot pull (offline after a CODE_SERVER_IMAGE bump)
// keeps the editor it has instead of losing it to a launch that cannot start.
describe('an idle editor launched with an older image', () => {
  const { session, ensure } = repositoryEditor;
  const key = ideSessionKey(session);
  const name = ideRunnerName(session);
  const pull = `pull ${CODE_SERVER_IMAGE}`;
  const olderSpec = () => SPEC.replace(CODE_SERVER_IMAGE, OLDER_IMAGE);
  const arrange = (registry: Record<string, string>) => {
    seed(repositoryEditor, differing(olderSpec()));
    h.state.registry.set(key, registry);
  };
  const idle = () => arrange({ refcount: '0', lastSeenAt: pastGrace() });
  const expectBoundedPull = () => {
    expect(h.state.pullTimeouts).toHaveLength(1);
    expect(h.state.pullTimeouts[0]).toBeGreaterThan(0);
    expect(h.state.pullTimeouts[0]).toBeLessThan(Infinity);
  };

  it('is kept and returned when the new image is absent and cannot be pulled', async () => {
    idle();
    h.state.imagePresent = false;
    h.state.pullFails = true;

    expect(await ensure()).toEqual({ container: name });

    // The pull was tried, within a bound; nothing was removed, launched or registered.
    expect(mutations()).toEqual([pull]);
    expectBoundedPull();
    expect(h.state.containers.get(name)?.labels[SPEC_LABEL]).toBe(olderSpec());
  });

  it('is kept when the volumes for its replacement cannot be prepared', async () => {
    idle();
    h.state.prepFails = true;

    await expect(ensure()).rejects.toThrow('IDE volume prep failed');

    // Removed only right before the launch, so a failure before it leaves the editor running.
    expect(mutations()).toEqual([]);
    expect(h.state.containers.get(name)?.labels[SPEC_LABEL]).toBe(olderSpec());
  });

  it('is replaced once the absent new image is pulled, the pull coming first', async () => {
    idle();
    h.state.imagePresent = false;

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([pull, `hset ${key}`, `rm ${name}`, `run ${name}`]);
    expectBoundedPull();
    expect(h.state.containers.get(name)?.labels[SPEC_LABEL]).toBe(SPEC);
  });

  it('is replaced without a pull when the host already has the new image', async () => {
    idle();
    h.state.imagePresent = true;

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([`hset ${key}`, `rm ${name}`, `run ${name}`]);
    expect(h.state.pullTimeouts).toEqual([]);
  });

  it('is kept without looking at any image while it is in use', async () => {
    arrange({ refcount: '1', lastSeenAt: pastGrace() });
    h.state.imagePresent = false;
    h.state.pullFails = true;

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([]);
  });
});

// Only a stale idle editor has its image checked. The two launches below are decided as before.
describe('an editor that is not a stale idle one', () => {
  const { session, ensure } = repositoryEditor;
  const key = ideSessionKey(session);
  const name = ideRunnerName(session);

  it('holding another workspace is removed even when no image can be had', async () => {
    seed(repositoryEditor, {
      [SPEC_LABEL]: SPEC,
      [RUNNER_SUBPATH_LABEL]: `${USER}/another-repository`,
    });
    h.state.imagePresent = false;
    h.state.pullFails = true;

    // The launch fails for want of the image, but the editor on the wrong workspace is gone.
    await expect(ensure()).rejects.toThrow();

    expect(mutations()).toEqual([`stop ${name}`, `rm ${name}`, `hset ${key}`]);
    expect(h.state.containers.has(name)).toBe(false);
  });

  it('missing altogether is launched by docker run, which pulls the image itself', async () => {
    h.state.imagePresent = false;

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([`hset ${key}`, `run ${name}`]);
  });
});

describe('an editor launched with the current spec', () => {
  it('is reused without removing, launching, writing or reading the registry', async () => {
    const { session, ensure } = repositoryEditor;
    const key = ideSessionKey(session);
    await ensure();
    // An idle entry, which would allow a replacement if anything consulted it.
    h.state.registry.set(key, { refcount: '0', lastSeenAt: pastGrace() });
    h.state.calls.length = 0;

    expect(await ensure()).toEqual({ container: ideRunnerName(session) });

    expect(h.state.calls).toEqual([]);
  });
});

describe('a running editor whose launch spec cannot be read', () => {
  it('is kept: what cannot be read is not called stale', async () => {
    const { session, ensure } = repositoryEditor;
    seed(repositoryEditor, {});
    h.state.unreadableLabel = SPEC_LABEL;

    expect(await ensure()).toEqual({ container: ideRunnerName(session) });

    expect(mutations()).toEqual([]);
  });
});

// What docker cannot be asked is neither another workspace nor a stale launch, so the editor is
// kept whatever its registry says.
describe('a running editor whose workspace label cannot be read', () => {
  const { session, ensure } = repositoryEditor;
  const key = ideSessionKey(session);
  const name = ideRunnerName(session);

  describe.each([
    ['the current spec', () => ({ [SPEC_LABEL]: SPEC })],
    ['no spec label', () => ({})],
  ])('launched with %s', (_launch, labels) => {
    it.each([...idleRegistries, ...heldRegistries])(
      'is kept and returned: %s',
      async (_registry, arrange) => {
        const launched = labels();
        seed(repositoryEditor, launched);
        arrange(key);
        h.state.unreadableLabel = RUNNER_SUBPATH_LABEL;

        expect(await ensure()).toEqual({ container: name });

        expect(mutations()).toEqual([]);
        expect(h.state.containers.get(name)?.labels).toEqual({
          'haive.repo.id': REPO,
          'haive.checkout.identity': '1:2',
          [RUNNER_SUBPATH_LABEL]: SUBPATH,
          [IDE_MOUNTS_LABEL]: mountsIdentity({ mounts: [], masks: [] }),
          ...launched,
        });
      },
    );
  });
});

describe('a running editor whose workspace label is empty', () => {
  it('is recreated: a container from before the label existed mounts the whole volume', async () => {
    const { session, ensure } = repositoryEditor;
    const key = ideSessionKey(session);
    const name = ideRunnerName(session);
    seed(repositoryEditor, { [SPEC_LABEL]: SPEC, [RUNNER_SUBPATH_LABEL]: '' });

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([`stop ${name}`, `rm ${name}`, `hset ${key}`, `run ${name}`]);
  });
});

/** `db`, except that the task lookup reading the debug flag fails. Told apart by the columns it asks
 *  for: every other lookup the ensure makes is `db`'s own. */
const dbFailingDebugLookup = (): Database => {
  const { tasks } = fake.db.query;
  return {
    ...fake.db,
    query: {
      ...fake.db.query,
      tasks: {
        ...tasks,
        findFirst: (opts?: { columns?: { debugMode?: boolean } }) =>
          opts?.columns?.debugMode === true
            ? Promise.reject(new Error('connection terminated'))
            : tasks.findFirst(opts),
      },
    },
  } as unknown as Database;
};
const installs = () => h.state.execs.filter((argv) => argv.includes('--install-extension'));

// The debug setup runs once the editor is up, so a database error in it must not fail the ensure.
describe('a task editor whose debug flag cannot be looked up', () => {
  it('is up and returned, without the debug setup', async () => {
    const { session } = taskEditor;
    const name = ideRunnerName(session);
    const ensured = ensureIdeRunnerStarted(dbFailingDebugLookup(), session, USER, '{}');

    await expect(ensured).resolves.toEqual({ container: name });

    expect(h.state.containers.has(name)).toBe(true);
    expect(installs()).toEqual([]);
  });
});

describe('a debug-mode task editor', () => {
  it('logs only termination details for extension and forward failures', async () => {
    const output = randomBytes(16).toString('hex');
    h.state.debugFailure = Object.assign(new Error(output), { code: 13, stderr: output });
    h.state.containers.set(appRunnerName(DEBUG_TASK), {
      running: true,
      labels: { 'haive.task.id': DEBUG_TASK },
    });
    warn.mockClear();
    await ensureIdeRunnerStarted(db, DEBUG_TASK, USER, '{}');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
    expect(warn).toHaveBeenCalledTimes(3);
    for (const [fields] of warn.mock.calls) {
      expect(fields).toMatchObject({
        container: 'container-id',
        name: 'Error',
        code: 13,
        exitCode: 13,
        reason: 'nonzero_exit',
      });
    }
  });

  it('has the PHP debugger installed in it', async () => {
    const name = ideRunnerName(DEBUG_TASK);

    expect(await ensureIdeRunnerStarted(db, DEBUG_TASK, USER, '{}')).toEqual({ container: name });

    expect(installs()).toHaveLength(1);
    expect(installs()[0]![1]).toBe('container-id');
  });
});

describe('a fresh editor boot', () => {
  it('stamps the image and flags it launched with', async () => {
    await repositoryEditor.ensure();
    const args = h.state.runs[0]!;
    expect(args.indexOf(CODE_SERVER_IMAGE)).toBeGreaterThan(-1);
    const labels = args.filter((_arg, index) => args[index - 1] === '--label');
    expect(labels).toContain(`${SPEC_LABEL}=${specOf(args)}`);
  });

  it('registers the session before the launch, over an entry an earlier container left idle', async () => {
    const { session, ensure } = repositoryEditor;
    const key = ideSessionKey(session);
    h.state.registry.set(key, { refcount: '0', lastSeenAt: pastGrace() });
    const before = Date.now();

    await ensure();

    expect(mutations()).toEqual([`hset ${key}`, `run ${ideRunnerName(session)}`]);
    expect(Number(h.state.registry.get(key)?.lastSeenAt)).toBeGreaterThanOrEqual(before);
  });

  it('leaves the session registered when the launch fails after the container exists', async () => {
    const { session, ensure } = repositoryEditor;
    h.state.runFails = true;

    await expect(ensure()).rejects.toThrow('docker run timed out');

    expect(h.state.registry.has(ideSessionKey(session))).toBe(true);
  });
});

describe('an editor holding another workspace', () => {
  it.each([
    ['the current spec', () => ({ [SPEC_LABEL]: SPEC })],
    ['no spec label', () => ({})],
  ])('is still recreated while in use, launched with %s', async (_launch, labels) => {
    const { session, ensure } = repositoryEditor;
    const key = ideSessionKey(session);
    const name = ideRunnerName(session);
    seed(repositoryEditor, { ...labels(), [RUNNER_SUBPATH_LABEL]: `${USER}/another-repository` });
    h.state.registry.set(key, { refcount: '1', lastSeenAt: String(Date.now()) });

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([`stop ${name}`, `rm ${name}`, `hset ${key}`, `run ${name}`]);
    expect(h.state.registry.get(key)?.refcount).toBe('1');
  });
});

describe('a task editor', () => {
  it('is replaced once idle when it was launched with another image or flags', async () => {
    const { session, ensure } = taskEditor;
    const key = ideSessionKey(session);
    const name = ideRunnerName(session);
    seed(taskEditor, {});
    h.state.registry.set(key, { refcount: '0', lastSeenAt: pastGrace() });

    expect(await ensure()).toEqual({ container: name });

    expect(mutations()).toEqual([`hset ${key}`, `rm ${name}`, `run ${name}`]);
    expect(h.state.containers.get(name)?.labels).toMatchObject({
      [SPEC_LABEL]: SPEC,
      'haive.task.id': TASK,
    });
  });
});

describe('editor inspect failures', () => {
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
  ])('preserves the editor on %s and allows Retry', async (_label, error, existenceOnly) => {
    seed(repositoryEditor, { [SPEC_LABEL]: SPEC });
    h.state.containers.get(ideRunnerName(repositoryEditor.session))!.running = !existenceOnly;
    h.state.probeFailure = error;
    h.state.failExistenceOnly = existenceOnly;

    const errorRead = await repositoryEditor.ensure().catch((err: unknown) => err);
    expect(mutations()).toEqual([]);
    expect(errorRead).toBeInstanceOf(Error);
    expect((errorRead as Error).message).toMatch(/Cannot determine.*Retry/);
    expect(h.state.containers.has(ideRunnerName(repositoryEditor.session))).toBe(true);

    h.state.probeFailure = null;
    h.state.containers.get(ideRunnerName(repositoryEditor.session))!.running = true;
    await expect(repositoryEditor.ensure()).resolves.toEqual({
      container: ideRunnerName(repositoryEditor.session),
    });
  });
});

it('forces removal after a failed idle stop and confirms the editor is gone', async () => {
  seed(taskEditor, {});
  h.state.stopFails = true;
  const name = ideRunnerName(TASK);
  await expect(stopIdeRunner(TASK)).resolves.toBe(true);
  expect(h.docker).toHaveBeenCalledWith(
    'docker',
    ['stop', '--time', '10', name],
    expect.anything(),
  );
  expect(h.docker).toHaveBeenCalledWith('docker', ['rm', '-f', '-v', name], expect.anything());
  expect(h.state.containers.has(name)).toBe(false);
});

it('refuses an idle editor that remains after forced removal fails', async () => {
  seed(taskEditor, {});
  h.state.removal = 'failed';
  await expect(stopIdeRunner(TASK)).resolves.toBe(false);
  expect(h.state.containers.get(ideRunnerName(TASK))?.running).toBe(false);
});

it.each(['stop', 'rm'])('reports a typed error when strict %s fails', async (verb) => {
  seed(taskEditor, {});
  h.state.stopFails = verb === 'stop';
  if (verb === 'rm') h.state.removal = 'failed';
  const stopped = stopIdeRunner(TASK, true);
  await expect(stopped).rejects.toBeInstanceOf(RunnerProbeError);
  await expect(stopped).rejects.toThrow(`Could not remove editor ${ideRunnerName(TASK)}`);
  expect(h.state.containers.has(ideRunnerName(TASK))).toBe(true);
});

it('accepts a concurrent removal and an already absent editor', async () => {
  seed(taskEditor, {});
  h.state.removal = 'raced';
  await expect(stopIdeRunner(TASK)).resolves.toBe(true);
  await expect(stopIdeRunner(TASK)).resolves.toBe(true);
});

it('keeps repository editor data until container removal succeeds', async () => {
  seed(repositoryEditor, {});
  h.state.removal = 'failed';
  const removal = killRepoIdeRunner(REPO);
  await expect(removal).rejects.toBeInstanceOf(RunnerProbeError);
  await expect(removal).rejects.toThrow(
    `Could not remove editor ${ideRunnerName(repositoryEditor.session)}`,
  );
  expect(mutations()).toEqual([`stop ${ideRunnerName(repositoryEditor.session)}`]);
  h.state.removal = 'ok';
  await expect(killRepoIdeRunner(REPO)).resolves.toBe(true);
  expect(mutations().at(-1)).toBe(`volume rm ${ideUserDataVolumeName(repositoryEditor.session)}`);
});

it('keeps the idle editor and its session when existence cannot be read', async () => {
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC });
  h.state.probeFailure = new Error('inspect unavailable');
  const result = await stopIdeRunner(repositoryEditor.session).catch((err: unknown) => err);
  expect(result).toBeInstanceOf(Error);
  expect(mutations()).toEqual([]);
});

it('skips persistent debug forwards when runtime presence is unknown', async () => {
  h.state.containers.set(appRunnerName(DEBUG_TASK), {
    running: true,
    labels: { 'haive.task.id': DEBUG_TASK },
  });
  h.state.probeTarget = ddevRunnerName(DEBUG_TASK);
  h.state.probeFailure = new Error('inspect unavailable');
  await expect(ensureIdeRunnerStarted(db, DEBUG_TASK, USER, '{}')).resolves.toEqual({
    container: ideRunnerName(DEBUG_TASK),
  });
  expect(h.state.execs.filter((args) => args.includes('-d'))).toEqual([]);
});

it('preserves repository editor data when its runner presence is unknown', async () => {
  h.state.probeFailure = new Error('inspect unavailable');
  const result = await killRepoIdeRunner(REPO).catch((err: unknown) => err);
  expect(mutations()).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it.each([
  ['in use', 'volume is in use', false],
  ['timed out', 'volume is in use', true],
  ['failed', 'daemon refused', false],
] as const)(
  'classifies a failed repository editor volume removal as %s',
  async (reason, detail, timedOut) => {
    const output = randomBytes(16).toString('hex');
    const volume = ideUserDataVolumeName(repositoryEditor.session);
    vi.mocked(defaultDockerRunner.volumeRemove).mockResolvedValueOnce({
      ok: false,
      exitCode: 1,
      stderr: `${detail} ${output}`,
      timedOut,
    });
    warn.mockClear();
    const removed = await killRepoIdeRunner(REPO);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryId: REPO, volume, reason, exitCode: 1 }),
      expect.any(String),
    );
    expect(removed).toBe(false);
  },
);

it.each(['nonzero exit', 'rejection'])(
  'treats an already removed repository editor volume as success on %s',
  async (failure) => {
    const stderr = 'Error response from daemon: no such volume: editor';
    const remove = vi.mocked(defaultDockerRunner.volumeRemove);
    if (failure === 'rejection') remove.mockRejectedValueOnce(new Error(stderr));
    else remove.mockResolvedValueOnce({ ok: false, exitCode: 1, stderr });
    warn.mockClear();
    await expect(killRepoIdeRunner(REPO)).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
  },
);

it('keeps a rejected repository editor volume removal safe for retry', async () => {
  const output = randomBytes(16).toString('hex');
  vi.mocked(defaultDockerRunner.volumeRemove).mockRejectedValueOnce(
    Object.assign(new Error(output), { code: 'ENOENT', stderr: output }),
  );
  warn.mockClear();
  await expect(killRepoIdeRunner(REPO)).resolves.toBe(false);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(output);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      repositoryId: REPO,
      volume: ideUserDataVolumeName(repositoryEditor.session),
      reason: 'failed',
      code: 'ENOENT',
    }),
    expect.any(String),
  );
});

it('removes repository editor data once its runner is confirmed absent', async () => {
  await expect(killRepoIdeRunner(REPO)).resolves.toBe(true);
  expect(mutations()).toEqual([`volume rm ${ideUserDataVolumeName(repositoryEditor.session)}`]);
});

it('keeps repository editor data when ownership inspection fails, then removes it on Retry', async () => {
  const name = ideRunnerName(repositoryEditor.session);
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC });
  h.state.unreadableLabel = INSTALL_LABEL;

  await expect(killRepoIdeRunner(REPO)).rejects.toBeInstanceOf(RunnerProbeError);

  expect(h.state.containers.has(name)).toBe(true);
  expect(mutations()).toEqual([]);

  h.state.unreadableLabel = null;
  await killRepoIdeRunner(REPO);
  expect(h.state.containers.has(name)).toBe(false);
  expect(mutations()).toEqual([
    `stop ${name}`,
    `rm ${name}`,
    `volume rm ${ideUserDataVolumeName(repositoryEditor.session)}`,
  ]);
});

it.each([undefined, '999:2'])(
  'keeps a legacy or same-inode Editor without replacement evidence (%s)',
  async (identity) => {
    seed(repositoryEditor, { [SPEC_LABEL]: SPEC, 'haive.checkout.identity': identity ?? '' });
    h.state.registry.set(ideSessionKey(repositoryEditor.session), {
      refcount: '1',
      lastSeenAt: String(Date.now()),
    });
    await repositoryEditor.ensure();
    expect(h.state.runs).toHaveLength(0);
    expect(h.state.calls.some((call) => call.startsWith('stop '))).toBe(false);
    expect(h.state.calls.some((call) => call.startsWith('volume rm '))).toBe(false);
  },
);

it('waits for an in-flight task editor boot before listing containers for teardown', async () => {
  const starting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  h.state.beforeRun = () => {
    starting.resolve();
    return resume.promise;
  };
  const opening = taskEditor.ensure();
  await starting.promise;
  const teardown = killTaskIdeContainers(TASK, db, { keepUserData: true });
  resume.resolve();
  await opening;
  await expect(teardown).resolves.toBe(1);
  expect(h.state.containers.has(ideRunnerName(TASK))).toBe(false);
});

it('drains an Editor boot started before cloning and delayed past the close pass', async () => {
  let entered!: () => void;
  const arrived = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  h.state.beforeRun = async () => {
    entered();
    await gate;
  };
  const opening = repositoryEditor.ensure();
  const refused = expect(opening).rejects.toMatchObject({ code: 'checkout_unavailable' });
  await arrived;
  let stopped = false;
  const suspension = interactiveCheckouts.suspend(REPO, async () => {
    stopped = true;
    expect(h.state.containers.has(ideRunnerName(repositoryEditor.session))).toBe(true);
    h.state.containers.delete(ideRunnerName(repositoryEditor.session));
  });
  expect(stopped).toBe(false);
  resume();
  await refused;
  (await suspension)();
  expect(stopped).toBe(true);
  expect(h.state.containers.has(ideRunnerName(repositoryEditor.session))).toBe(false);
});

it('keeps an idle legacy unstamped Editor when no checkout was replaced', async () => {
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC, 'haive.checkout.identity': '' });
  h.state.registry.set(ideSessionKey(repositoryEditor.session), {
    refcount: '0',
    lastSeenAt: pastGrace(),
  });
  await repositoryEditor.ensure();
  expect(h.state.runs).toHaveLength(0);
  expect(h.state.calls.some((call) => call.startsWith('stop '))).toBe(false);
});

it('replaces an idle Editor with a different inode after process-local state is lost', async () => {
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC, 'haive.checkout.identity': '1:999' });
  h.state.registry.set(ideSessionKey(repositoryEditor.session), {
    refcount: '0',
    lastSeenAt: pastGrace(),
  });
  await repositoryEditor.ensure();
  expect(h.state.runs).toHaveLength(1);
  expect(h.state.calls.some((call) => call.startsWith('stop '))).toBe(true);
  expect(h.state.calls.some((call) => call.startsWith('volume rm '))).toBe(false);
});

it('replaces a different stamped inode even when its Editor registry is held', async () => {
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC, 'haive.checkout.identity': '1:999' });
  h.state.registry.set(ideSessionKey(repositoryEditor.session), {
    refcount: '1',
    lastSeenAt: String(Date.now()),
  });
  await repositoryEditor.ensure();
  expect(h.state.runs).toHaveLength(1);
  expect(h.state.calls.some((call) => call.startsWith('stop '))).toBe(true);
  expect(h.state.calls.some((call) => call.startsWith('volume rm '))).toBe(false);
});

it('keeps a held Editor when its checkout identity label is unreadable', async () => {
  seed(repositoryEditor, { [SPEC_LABEL]: SPEC });
  h.state.registry.set(ideSessionKey(repositoryEditor.session), {
    refcount: '1',
    lastSeenAt: String(Date.now()),
  });
  h.state.unreadableLabel = 'haive.checkout.identity';
  await repositoryEditor.ensure();
  expect(h.state.runs).toHaveLength(0);
  expect(mutations()).toEqual([]);
});

describe('an editor on a repository that is not ready', () => {
  const setStatus = async (status: 'ready' | 'cloning') => {
    await db.update(schema.repositories).set({ status }).where(eq(schema.repositories.id, REPO));
  };
  beforeEach(async () => {
    await setStatus('cloning');
    return () => setStatus('ready');
  });

  it.each([
    ['repository', repositoryEditor],
    ['task', taskEditor],
  ] as const)('refuses to launch a %s editor and starts no container', async (_name, editor) => {
    await expect(editor.ensure()).rejects.toMatchObject({ code: 'checkout_unavailable' });
    expect(h.state.runs).toHaveLength(0);
  });
});

it('forwards both debug ports to the owned app when a colliding task holds DDEV', async () => {
  const other = '00000001-0000-4000-8000-0000000000c3';
  h.state.containers.set(ddevRunnerName(other), {
    running: true,
    labels: { 'haive.task.id': other },
  });
  const app = appRunnerName(DEBUG_TASK);
  h.state.containers.set(app, { running: true, labels: { 'haive.task.id': DEBUG_TASK } });
  await ensureIdeRunnerStarted(db, DEBUG_TASK, USER, '{}');
  const forwards = h.state.execs.filter((args) => args.includes('-d')).map((args) => args.at(-1));
  expect(forwards).toEqual(
    [9223, 9229].map((port) => expect.stringContaining(`net.connect(${port},'${app}')`)),
  );
});
