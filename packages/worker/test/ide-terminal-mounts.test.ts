import { PassThrough } from 'node:stream';
import { statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import {
  CODE_SERVER_IMAGE,
  INSTALL_LABEL,
  RUNNER_SUBPATH_LABEL,
  SHARED_VOLUME,
  ideRunnerName,
  ideSessionKey,
  installId,
  repoIdeSessionId,
  volumeName,
} from '@haive/shared';

// IDE and terminal mounts match the agent sandbox. Both real entry points run against a fake
// docker and a real tree on disk; assertions are on what the started container would see.

// Both roots are read from the environment at import time, so they exist before the imports below.
const storageRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-mounts-repos-'));
const wrapperRoot = await mkdtemp(path.join(os.tmpdir(), 'haive-mounts-wrappers-'));
process.env.REPO_STORAGE_ROOT = storageRoot;
process.env.SANDBOX_WRAPPER_WORKER_PATH = wrapperRoot;
delete process.env.CONFIG_ENCRYPTION_KEY;
delete process.env.SANDBOX_NETWORK;

interface Editor {
  running: boolean;
  labels: Record<string, string>;
  mounts: string[];
}

const h = vi.hoisted(() => {
  const state = {
    editors: new Map<string, Editor>(),
    registry: new Map<string, Record<string, string>>(),
    calls: [] as string[],
    /** Formats `docker inspect` cannot answer. */
    unreadable: null as null | ((format: string) => boolean),
  };
  const out = (stdout: string) => ({ stdout, stderr: '' });
  const docker = async (_command: string, args: string[]) => {
    const [verb, ...rest] = args;
    const last = rest[rest.length - 1]!;
    if (verb === 'ps') {
      const filter = rest.indexOf('--filter') + 1;
      const name = rest[filter]?.startsWith('name=') ? rest[filter]!.slice(7, -1) : '';
      const editor = state.editors.get(name);
      return out(
        editor
          ? `${editor.running ? 'running' : 'exited'}|${name}|${editor.labels['haive.repo.id'] ?? editor.labels['haive.task.id']}`
          : '',
      );
    }
    if (verb === 'inspect') {
      const editor = state.editors.get(last);
      if (!editor) throw new Error('No such container');
      const format = rest[0] === '-f' || rest[0] === '--format' ? rest[1]! : '';
      if (state.unreadable?.(format)) throw new Error('docker inspect timed out');
      const label = /^\{\{index \.Config\.Labels "(.+)"\}\}$/.exec(format)?.[1];
      if (label !== undefined) return out(`${editor.labels[label] ?? ''}\n`);
      if (format === '{{.Created}}') return out('2026-11-27T10:00:00Z\n');
      if (format === '{{json .Config.Labels}}') return out(JSON.stringify(editor.labels));
      if (format === '') return out(JSON.stringify([{ Config: { Labels: editor.labels } }]));
      throw new Error(`fake docker: unhandled inspect format ${format}`);
    }
    if (verb === 'stop') {
      state.calls.push(`stop ${last}`);
      const editor = state.editors.get(last);
      if (editor) editor.running = false;
      return out('');
    }
    if (verb === 'rm') {
      for (const name of rest.filter((arg) => !arg.startsWith('-'))) {
        if (state.editors.delete(name)) state.calls.push(`rm ${name}`);
      }
      return out('');
    }
    if (verb === 'run' && rest[0] === '-d') {
      const labels: Record<string, string> = {};
      const mounts: string[] = [];
      let name = '';
      rest.forEach((arg, index) => {
        const flag = rest[index - 1];
        if (flag === '--name') name = arg;
        if (flag === '--mount' || flag === '-v') mounts.push(arg);
        if (flag === '--label') {
          labels[arg.slice(0, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1);
        }
      });
      state.editors.set(name, { running: true, labels, mounts });
      state.calls.push(`run ${name}`);
      return out('container-id\n');
    }
    return out('{"status":"alive"}');
  };
  return { state, docker };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: h.docker }) };
});
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({
    hgetall: async (key: string) => ({ ...h.state.registry.get(key) }),
    hset: async (key: string, field: string, value: string) => {
      h.state.registry.set(key, { ...h.state.registry.get(key), [field]: value });
      return 1;
    },
  }),
  getBullRedis: vi.fn(),
}));
vi.mock('../src/sandbox/sandbox-core-image.js', () => ({ ensureSandboxCoreImage: async () => {} }));
vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    volumeExists: async () => true,
    volumeRemove: async () => {},
    run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  },
}));
// The real mount resolvers, without the queue around them.
vi.mock('../src/queues/cli-exec-queue.js', async () => {
  const resolvers = await import('../src/queues/cli-exec/resolvers.js');
  return {
    resolveRepoMount: resolvers.resolveRepoMount,
    resolveTaskRepoMount: resolvers.resolveTaskRepoMount,
    resolveTaskSandboxWorkdir: resolvers.resolveTaskSandboxWorkdir,
    resolveSandboxImageTag: async () => 'sandbox:test',
  };
});

const { ensureIdeRunnerStarted, ensureRepoIdeRunnerStarted } =
  await import('../src/sandbox/ide-runner.js');
const { TerminalSessionManager } = await import('../src/terminal/terminal-session-manager.js');

const USER = '00000000-0000-4000-8000-0000000000a1';
const REPO = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const PROVIDER = '00000000-0000-4000-8000-0000000000d1';
const SUBPATH = `${USER}/${REPO}`;
const repoDir = path.join(storageRoot, SUBPATH);
const worktreeDir = (name: string) => path.join(repoDir, '.haive', 'worktrees', name);
const REPOS_VOLUME = volumeName(SHARED_VOLUME.repos);
const WRAPPERS_VOLUME = volumeName(SHARED_VOLUME.wrappers);
const SHELL_ROOT = '/haive/workdir';
const IDE_ROOT = '/workspace';
const OWN = '.haive/worktrees/own';
const OTHER = '.haive/worktrees/other';

interface Mount {
  source: string;
  target: string;
  subpath?: string;
  readOnly: boolean;
}

/** What a container sees at `at`: the deepest mount that covers it. */
function view(mounts: Mount[], at: string) {
  const mount = mounts
    .filter((m) => at === m.target || at.startsWith(`${m.target}/`))
    .sort((a, b) => b.target.length - a.target.length)[0];
  if (!mount) return { writable: false, mounted: false, emptyFile: false };
  const rest = at.slice(mount.target.length + 1);
  const root =
    mount.source === REPOS_VOLUME
      ? storageRoot
      : mount.source === WRAPPERS_VOLUME
        ? wrapperRoot
        : null;
  const backing =
    mount.source === '/dev/null'
      ? '/dev/null'
      : root === null
        ? null
        : path.join(root, mount.subpath ?? '', rest);
  let emptyFile = backing === '/dev/null';
  if (!emptyFile && backing) {
    try {
      const entry = statSync(backing);
      emptyFile = entry.isFile() && entry.size === 0;
    } catch {
      emptyFile = false;
    }
  }
  return { writable: !mount.readOnly, mounted: true, emptyFile };
}

const isMountPoint = (mounts: Mount[], at: string) => mounts.some((m) => m.target === at);

/** A `docker run` mount argument, `--mount` or `-v`. */
function parseRunMount(spec: string): Mount {
  if (spec.startsWith('type=')) {
    const fields = new Map<string, string | undefined>(
      spec.split(',').map((f) => [f.split('=')[0]!, f.split('=')[1]]),
    );
    return {
      source: fields.get('source') ?? '',
      target: fields.get('destination') ?? fields.get('target') ?? '',
      subpath: fields.get('volume-subpath'),
      readOnly: fields.has('readonly'),
    };
  }
  const [source, target, mode] = spec.split(':');
  return { source: source!, target: target!, readOnly: mode === 'ro' };
}

// ---- fake dockerode for the Terminal ----

interface HostMount {
  Source: string;
  Target: string;
  ReadOnly?: boolean;
  VolumeOptions?: { Subpath?: string };
}
interface Shell {
  labels: Record<string, string>;
  hostConfig: { Mounts?: HostMount[]; Binds?: string[] };
}

const shells = new Map<string, Shell>();
const created: { name: string; shell: Shell }[] = [];
const removed: string[] = [];
const attachDirs: (string | undefined)[] = [];

const shellMounts = (shell: Shell): Mount[] => [
  ...(shell.hostConfig.Binds ?? []).map(parseRunMount),
  ...(shell.hostConfig.Mounts ?? []).map((m) => ({
    source: m.Source,
    target: m.Target,
    subpath: m.VolumeOptions?.Subpath,
    readOnly: m.ReadOnly ?? false,
  })),
];

const dockerode = {
  getNetwork: () => ({ connect: async () => undefined }),
  getContainer: (name: string) => ({
    id: name,
    inspect: async () => {
      const shell = shells.get(name);
      if (!shell) throw Object.assign(new Error('No such container'), { statusCode: 404 });
      return {
        Id: name,
        State: { Running: true },
        Config: { Labels: shell.labels },
        HostConfig: shell.hostConfig,
        Mounts: shellMounts(shell).map((m) => ({
          Name: m.source,
          Destination: m.target,
          RW: !m.readOnly,
        })),
      };
    },
    start: async () => undefined,
    stop: async () => undefined,
    remove: async () => {
      if (shells.delete(name)) removed.push(name);
    },
    exec: async (opts: { Cmd: string[]; WorkingDir?: string }) => {
      const attach = opts.Cmd[1] === 'new-session';
      if (attach) attachDirs.push(opts.WorkingDir);
      return {
        start: async () => {
          const stream = new PassThrough();
          if (!attach) {
            stream.resume();
            setImmediate(() => stream.end());
          }
          return stream;
        },
        inspect: async () => ({ ExitCode: opts.Cmd[1] === 'display-message' ? 1 : 0 }),
        resize: async () => undefined,
      };
    },
  }),
  createContainer: async (opts: {
    name: string;
    Labels: Record<string, string>;
    HostConfig: Shell['hostConfig'];
  }) => {
    const shell = { labels: opts.Labels, hostConfig: opts.HostConfig };
    shells.set(opts.name, shell);
    created.push({ name: opts.name, shell });
    return dockerode.getContainer(opts.name);
  },
};

// ---- database and tree ----

let fake: ReturnType<typeof makeDb>;
function makeDb() {
  const db = createFakeDb({
    codexTerminalAuth: schema.codexTerminalAuth,
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    cliProviders: schema.cliProviders,
    cliProviderSecrets: schema.cliProviderSecrets,
  });
  db.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    source: 'git_url',
    status: 'ready',
    storagePath: repoDir,
  });
  db.insert(schema.cliProviders, {
    id: PROVIDER,
    userId: USER,
    name: 'codex',
    enabled: true,
    authMode: 'subscription',
    isolateAuth: false,
  });
  return db;
}
const db = () => fake.db as unknown as Database;

/** A workflow task in its own worktree, or at the repository root when the step was skipped. */
function seedTask(at: 'worktree' | 'root') {
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type: 'workflow',
    status: 'running',
    ...(at === 'worktree' ? { worktreeBranch: 'own', worktreePath: worktreeDir('own') } : {}),
  });
  fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: '01-worktree-setup',
    round: 0,
    status: at === 'worktree' ? 'done' : 'skipped',
  });
}

async function makeWorktree(root: string, name: string) {
  const dir = path.join(root, '.haive', 'worktrees', name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '.git'), `gitdir: /nowhere/worktrees/${name}\n`);
  await writeFile(path.join(dir, 'app.txt'), 'a\n');
}

/** The repository tree every test starts from, built once and copied, since tests write into it. */
const templateDir = path.join(storageRoot, 'template');

beforeAll(async () => {
  await mkdir(path.join(templateDir, '.git'), { recursive: true });
  await writeFile(path.join(templateDir, '.git', 'config'), '[core]\n');
  await writeFile(path.join(templateDir, 'app.txt'), 'a\n');
  await makeWorktree(templateDir, 'own');
  await makeWorktree(templateDir, 'other');
});

beforeEach(async () => {
  h.state.editors.clear();
  h.state.registry.clear();
  h.state.calls.length = 0;
  h.state.unreadable = null;
  shells.clear();
  created.length = 0;
  removed.length = 0;
  attachDirs.length = 0;
  fake = makeDb();
  await rm(repoDir, { recursive: true, force: true });
  await cp(templateDir, repoDir, { recursive: true });
});

afterAll(async () => {
  await rm(storageRoot, { recursive: true, force: true });
  await rm(wrapperRoot, { recursive: true, force: true });
});

async function openShell(scope: 'task' | 'repo' = 'task') {
  const manager = new TerminalSessionManager({
    db: db(),
    redis: {
      publish: async () => 0,
      set: async () => 'OK',
      hset: async () => 0,
      hsetnx: async () => 0,
    } as never,
    subscriberRedis: {
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
      on: () => undefined,
    } as never,
    docker: dockerode as never,
    buildMcpServers: async () => [],
  });
  const result = await (
    manager as unknown as { openSession: (req: unknown) => Promise<{ ok: boolean }> }
  ).openSession({
    op: 'open',
    correlationId: 'c1',
    userId: USER,
    cliProviderId: PROVIDER,
    scope,
    ...(scope === 'task' ? { taskId: TASK } : { repositoryId: REPO }),
  });
  expect(result).toMatchObject({ ok: true });
}

async function freshShell(): Promise<Mount[]> {
  await openShell();
  expect(created).toHaveLength(1);
  return shellMounts(created[0]!.shell);
}

const taskEditor = {
  session: TASK,
  ensure: () => ensureIdeRunnerStarted(db(), TASK, USER, '{}'),
};
const repositoryEditor = {
  session: repoIdeSessionId(REPO),
  ensure: () => ensureRepoIdeRunnerStarted(db(), REPO, USER, '{}'),
};

async function freshEditor(editor: typeof taskEditor): Promise<Mount[]> {
  await editor.ensure();
  const run = h.state.editors.get(ideRunnerName(editor.session));
  expect(run).toBeDefined();
  return run!.mounts.map(parseRunMount);
}

describe('task terminal of a task working in a worktree', () => {
  beforeEach(() => seedTask('worktree'));
  const at = (rel: string) => `${SHELL_ROOT}/${rel}`;

  it('starts in the worktree', async () => {
    await freshShell();
    expect(attachDirs).toEqual([at(OWN)]);
  });

  it('mounts the repository git data read-only', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at('.git/config'))).toMatchObject({ mounted: true, writable: false });
  });

  it('mounts the Haive directory on its own', async () => {
    const mounts = await freshShell();
    expect(isMountPoint(mounts, at('.haive'))).toBe(true);
  });

  it('mounts the other worktrees read-only', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at(`${OTHER}/app.txt`))).toMatchObject({ mounted: true, writable: false });
    expect(view(mounts, at(`${OTHER}/.git`)).writable).toBe(false);
  });

  it('keeps its own worktree writable', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at(`${OWN}/app.txt`)).writable).toBe(true);
  });

  it('covers its own worktree git data with an empty read-only file', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at(`${OWN}/.git`))).toMatchObject({ writable: false, emptyFile: true });
  });
});

describe('task terminal of a task at the repository root', () => {
  beforeEach(() => seedTask('root'));
  const at = (rel: string) => `${SHELL_ROOT}/${rel}`;

  it('mounts git data read-only and keeps root files writable', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at('.git/config'))).toMatchObject({ mounted: true, writable: false });
    expect(view(mounts, at('app.txt')).writable).toBe(true);
  });

  it('mounts the worktrees directory read-only', async () => {
    const mounts = await freshShell();
    expect(view(mounts, at(`${OTHER}/app.txt`))).toMatchObject({ mounted: true, writable: false });
    expect(view(mounts, at(`${OWN}/app.txt`)).writable).toBe(false);
    expect(isMountPoint(mounts, at('.haive'))).toBe(true);
  });

  it('covers a git data file with an empty read-only file', async () => {
    await rm(path.join(repoDir, '.git'), { recursive: true });
    await writeFile(path.join(repoDir, '.git'), 'gitdir: /nowhere\n');
    const mounts = await freshShell();
    expect(view(mounts, at('.git'))).toMatchObject({ writable: false, emptyFile: true });
  });
});

describe('editor on a worktree', () => {
  beforeEach(() => seedTask('worktree'));

  it('covers the workspace git data with an empty read-only file', async () => {
    const mounts = await freshEditor(taskEditor);
    expect(view(mounts, `${IDE_ROOT}/.git`)).toMatchObject({ writable: false, emptyFile: true });
  });

  it('keeps the other files writable', async () => {
    const mounts = await freshEditor(taskEditor);
    expect(view(mounts, `${IDE_ROOT}/app.txt`).writable).toBe(true);
  });
});

describe.each([
  ['task editor on a task with no worktree', taskEditor],
  ['repository editor', repositoryEditor],
])('%s', (_label, editor) => {
  beforeEach(() => seedTask('root'));

  it('mounts the workspace git data read-only and keeps the other files writable', async () => {
    const mounts = await freshEditor(editor);
    expect(view(mounts, `${IDE_ROOT}/.git/config`)).toMatchObject({
      mounted: true,
      writable: false,
    });
    expect(view(mounts, `${IDE_ROOT}/app.txt`).writable).toBe(true);
  });

  it('mounts the workspace worktrees directory read-only', async () => {
    const mounts = await freshEditor(editor);
    expect(view(mounts, `${IDE_ROOT}/${OTHER}/app.txt`).writable).toBe(false);
    expect(view(mounts, `${IDE_ROOT}/${OWN}/app.txt`).writable).toBe(false);
    expect(isMountPoint(mounts, `${IDE_ROOT}/.haive`)).toBe(true);
  });
});

// ---- containers created before this change ----
// The labels and mounts below are literally what the code wrote when this file was added.

const identityOf = async () => {
  const entry = await stat(repoDir, { bigint: true });
  return `${entry.dev}:${entry.ino}`;
};

async function earlierShell(scope: 'task' | 'repo'): Promise<string> {
  const scopeId = scope === 'task' ? TASK : REPO;
  const infix = scope === 'repo' ? 'repo-' : '';
  await openShell(scope);
  const name = created[0]!.name;
  expect(name).toContain(`${infix}${scopeId.slice(0, 8)}-`);
  const root: HostMount = {
    Source: REPOS_VOLUME,
    Target: SHELL_ROOT,
    ReadOnly: false,
    VolumeOptions: { Subpath: SUBPATH },
  };
  const gitDir: HostMount = {
    Source: REPOS_VOLUME,
    Target: `${SHELL_ROOT}/.git`,
    ReadOnly: true,
    VolumeOptions: { Subpath: `${SUBPATH}/.git` },
  };
  shells.set(name, {
    labels: {
      'haive.checkout.identity': await identityOf(),
      [RUNNER_SUBPATH_LABEL]: SUBPATH,
      [INSTALL_LABEL]: installId(),
      'haive.role': 'terminal-shell',
      'haive.scope': scope,
      'haive.user.id': USER,
      'haive.provider.id': PROVIDER,
      ...(scope === 'repo' ? { 'haive.repository.id': REPO } : { 'haive.task.id': TASK }),
    },
    hostConfig: { Binds: [], Mounts: scope === 'task' ? [gitDir, root] : [root] },
  });
  created.length = 0;
  removed.length = 0;
  return name;
}

describe('containers created before this change', () => {
  it.each(['worktree', 'root'] as const)(
    'replaces the task shell of a %s task once, then reuses it',
    async (where) => {
      seedTask(where);
      const name = await earlierShell('task');

      await openShell();
      expect(removed).toEqual([name]);
      expect(created.map((c) => c.name)).toEqual([name]);

      await openShell();
      expect(removed).toHaveLength(1);
      expect(created).toHaveLength(1);
    },
  );

  it('replaces the task shell when its worktree directory is recreated', async () => {
    seedTask('worktree');
    await openShell();
    await openShell();
    expect(created).toHaveLength(1);

    // The old directory stays on disk, so the new one cannot take over its inode.
    await rename(worktreeDir('own'), worktreeDir('own-previous'));
    await makeWorktree(repoDir, 'own');
    await openShell();
    expect(removed).toHaveLength(1);
    expect(created).toHaveLength(2);
    await openShell();
    expect(created).toHaveLength(2);
  });

  it('replaces the task shell when the task gains a worktree', async () => {
    seedTask('root');
    await openShell();
    await openShell();
    expect(created).toHaveLength(1);

    await fake.db
      .update(schema.tasks)
      .set({ worktreeBranch: 'own', worktreePath: worktreeDir('own') })
      .where(eq(schema.tasks.id, TASK));
    await fake.db
      .update(schema.taskSteps)
      .set({ status: 'done' })
      .where(eq(schema.taskSteps.taskId, TASK));
    await openShell();
    expect(attachDirs.at(-1)).toBe(`${SHELL_ROOT}/${OWN}`);
    expect(removed).toHaveLength(1);
    expect(created).toHaveLength(2);
    await openShell();
    expect(created).toHaveLength(2);
  });

  const earlierEditor = async (editor: typeof taskEditor, subpath: string) => {
    const name = ideRunnerName(editor.session);
    const spec = [
      CODE_SERVER_IMAGE,
      '--auth',
      'none',
      '--bind-addr',
      '0.0.0.0:8080',
      '--extensions-dir',
      '/ext',
      '--user-data-dir',
      '/udata',
      '--disable-telemetry',
      '--disable-update-check',
      '--disable-proxy',
      '/workspace',
    ].join(' ');
    h.state.editors.set(name, {
      running: true,
      mounts: [],
      labels: {
        [INSTALL_LABEL]: installId(),
        ...(editor.session === TASK ? { 'haive.task.id': TASK } : { 'haive.repo.id': REPO }),
        'haive.ide': '1',
        [RUNNER_SUBPATH_LABEL]: subpath,
        'haive.ide.spec': spec,
        'haive.checkout.identity': await identityOf(),
      },
    });
    // A browser tab is attached to it.
    h.state.registry.set(ideSessionKey(editor.session), {
      refcount: '1',
      lastSeenAt: String(Date.now()),
    });
    return name;
  };

  it.each([
    ['worktree task editor', 'worktree', taskEditor, `${SUBPATH}/${OWN}`],
    ['root task editor', 'root', taskEditor, SUBPATH],
    ['repository editor', 'root', repositoryEditor, SUBPATH],
  ] as const)(
    'stops and replaces the attached %s once, then reuses it',
    async (_label, where, editor, subpath) => {
      seedTask(where);
      const name = await earlierEditor(editor, subpath);

      await editor.ensure();
      expect(h.state.calls).toEqual([`stop ${name}`, `rm ${name}`, `run ${name}`]);

      await editor.ensure();
      expect(h.state.calls).toEqual([`stop ${name}`, `rm ${name}`, `run ${name}`]);
    },
  );

  it.each([
    ['nothing can be inspected', () => true],
    [
      'its newer settings cannot be read',
      (format: string) =>
        !/"(haive\.ide\.spec|haive\.checkout\.identity|haive\.runner\.subpath|haive\.install)"/.test(
          format,
        ),
    ],
  ])('keeps an editor when %s', async (_label, unreadable) => {
    seedTask('worktree');
    await earlierEditor(taskEditor, `${SUBPATH}/${OWN}`);
    h.state.unreadable = unreadable;

    await taskEditor.ensure();
    expect(h.state.calls).toEqual([]);
  });

  it('reuses the repository terminal', async () => {
    const name = await earlierShell('repo');
    await openShell('repo');
    expect(shells.has(name)).toBe(true);
    expect(removed).toEqual([]);
    expect(created).toEqual([]);
  });

  it('leaves the repository terminal mounts as they are', async () => {
    await openShell('repo');
    const { Mounts, Binds } = created[0]!.shell.hostConfig;
    expect(Mounts).toEqual([
      {
        Type: 'volume',
        Source: REPOS_VOLUME,
        Target: SHELL_ROOT,
        ReadOnly: false,
        VolumeOptions: { Subpath: SUBPATH, NoCopy: true },
      },
    ]);
    expect(Binds?.filter((bind) => bind.startsWith(`${REPOS_VOLUME}:`))).toEqual([]);
  });
});

vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
