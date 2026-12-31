import { setImmediate } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/sandbox/sandbox-kill.js', () => ({ listCliSandboxesForTask: async () => [] }));
const taskId = '11111111-1111-4111-8111-111111111111';
let template: string;
let sha256Template: string;
let sha256Oid: string;
let root: string;
let oid: string;
let mod: typeof import('../src/repo/scan-git-workspace.js');
let scratch: typeof import('../src/repo/scratch-workspace.js');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  }).trim();
beforeAll(async () => {
  template = await mkdtemp(path.join(tmpdir(), 'scan-template-'));
  git(template, 'init');
  git(template, 'config', 'maintenance.auto', 'false');
  await writeFile(path.join(template, 'file'), 'committed\n');
  git(template, 'add', 'file');
  git(
    template,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'fixture',
  );
  oid = git(template, 'rev-parse', 'HEAD');
  sha256Template = await mkdtemp(path.join(tmpdir(), 'scan-sha256-template-'));
  git(sha256Template, 'init', '--object-format=sha256');
  git(sha256Template, 'config', 'maintenance.auto', 'false');
  git(
    sha256Template,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '--allow-empty',
    '-m',
    'sha256',
  );
  sha256Oid = git(sha256Template, 'rev-parse', 'HEAD');
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
  await rm(sha256Template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'scan-lifecycle-'));
  await cp(template, path.join(root, 'source'), { recursive: true });
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  vi.resetModules();
  mod = await import('../src/repo/scan-git-workspace.js');
  scratch = await import('../src/repo/scratch-workspace.js');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const opts = () => ({ userId: 'owner', taskId, repositoryRoot: path.join(root, 'source') });
const store = () => path.join(scratch.taskScratchPath('owner', taskId), 'scan.git');
async function inventory(at: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (const name of (await readdir(at)).sort()) {
    const child = path.join(at, name);
    const s = await stat(child);
    rows.push([
      name,
      s.mode,
      s.size,
      s.mtimeMs,
      s.isDirectory() ? await inventory(child) : (await readFile(child)).toString('base64'),
    ]);
  }
  return rows;
}
it('creates and reopens a bare repository with only Haive config and borrowed objects, without source writes', async () => {
  const before = await inventory(path.join(root, 'source'));
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['rev-parse', '--is-bare-repository'])).stdout.trim()).toBe('true');
    expect((await handle.run(['cat-file', '-t', oid])).stdout.trim()).toBe('commit');
    expect(await readdir(path.join(store(), 'objects'))).toEqual(['info', 'pack']);
    expect(await readFile(path.join(store(), 'objects/info/alternates'), 'utf8')).toBe(
      `${path.join(root, 'source/.git/objects')}\n`,
    );
    expect((await handle.run(['config', '--local', '--list'])).stdout.trim().split('\n')).toEqual([
      'core.repositoryformatversion=0',
      'core.bare=true',
    ]);
    await handle.run(['update-ref', 'refs/heads/retained', oid]);
  });
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['rev-parse', 'refs/heads/retained'])).stdout.trim()).toBe(oid);
  });
  expect(await inventory(path.join(root, 'source'))).toEqual(before);
});
it('ignores hostile source, system, global and ambient command config, and hooks', async () => {
  const marker = path.join(root, 'executed');
  const hostile = `[core]\n fsmonitor = touch ${marker}\n hooksPath = ${path.join(root, 'hooks')}\n[remote "origin"]\n uploadpack = touch ${marker}\n[uploadpack]\n packObjectsHook = touch ${marker}\n[scan]\n hostile = true\n`;
  await writeFile(path.join(root, 'source/.git/config'), hostile);
  const external = path.join(root, 'hostile-config');
  await writeFile(external, hostile);
  await mkdir(path.join(root, 'hooks'));
  await writeFile(
    path.join(root, 'hooks/reference-transaction'),
    `#!/bin/sh\ntouch '${marker}'\n`,
    { mode: 0o755 },
  );
  vi.stubEnv('GIT_CONFIG_SYSTEM', external);
  vi.stubEnv('GIT_CONFIG_GLOBAL', external);
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'scan.ambient');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'bad');
  vi.stubEnv('GIT_DIR', path.join(root, 'source/.git'));
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['cat-file', '-t', oid])).stdout.trim()).toBe('commit');
    const config = await handle.run(['config', '--list']);
    expect(config.stdout).not.toContain('scan.hostile');
    expect(config.stdout).not.toContain('scan.ambient');
    await handle.run(['update-ref', 'refs/heads/test', oid]);
  });
  await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses a source objects directory link by name', async () => {
  await rm(path.join(root, 'source/.git/objects'), { recursive: true });
  await symlink(path.join(template, '.git/objects'), path.join(root, 'source/.git/objects'));
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('objects');
});
it.each(['alternates', 'http-alternates'])(
  'refuses nested objects/info/%s by name',
  async (name) => {
    await writeFile(path.join(root, 'source/.git/objects/info', name), '/outside\n');
    await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow(
      `objects/info/${name}`,
    );
  },
);
it('serializes use against cleanup, removes with task scratch, and expires the handle', async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const held = new Promise<void>((r) => {
    release = r;
  });
  let saved: Parameters<Parameters<typeof mod.withScanGitWorkspace>[1]>[0] | undefined;
  const use = mod.withScanGitWorkspace(opts(), async (handle) => {
    saved = handle;
    entered();
    await held;
  });
  await ready;
  let looked = false;
  const db = {
    query: {
      tasks: {
        findFirst: async () => ({ userId: 'owner', status: 'completed', orchestrationEpoch: 0 }),
      },
      cliInvocations: {
        findFirst: async () => {
          looked = true;
          return undefined;
        },
      },
    },
  } as never;
  const cleanup = scratch.cleanupTaskScratchWorkspace(db, taskId);
  for (let turn = 0; turn < 10; turn++) await setImmediate();
  expect(looked).toBe(false);
  release();
  await use;
  expect(await cleanup).toBe(true);
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(saved!.run(['rev-parse', '--is-bare-repository'])).rejects.toThrow('closed');
});
it('retains failed task scratch and reaps settled cancelled scratch', async () => {
  await mod.withScanGitWorkspace(opts(), async () => {});
  let status = 'failed';
  const db = {
    query: {
      tasks: { findFirst: async () => ({ userId: 'owner', status, orchestrationEpoch: 0 }) },
      cliInvocations: { findFirst: async () => undefined },
    },
  } as never;
  expect(await scratch.cleanupTaskScratchWorkspace(db, taskId)).toBe(false);
  expect((await stat(store())).isDirectory()).toBe(true);
  status = 'cancelled';
  await scratch.sweepOrphanScratchWorkspaces(db);
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses invalid owner and task ids before creating anything', async () => {
  for (const bad of [
    { userId: '../escape' },
    { userId: '.' },
    { taskId: '../escape' },
    { taskId: 'bad' },
  ]) {
    await expect(mod.withScanGitWorkspace({ ...opts(), ...bad }, async () => {})).rejects.toThrow(
      'Invalid scratch',
    );
  }
  expect(await readdir(root)).toEqual(['source']);
});

it('refuses a pre-existing store whose permissions expose config to the sandbox', async () => {
  await mod.withScanGitWorkspace(opts(), async () => {});
  await chmod(store(), 0o755);
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('non-private');
});
it('holds scratch until a started unawaited command ends, even when the callback fails', async () => {
  const runner = await import('../src/repo/git-exec.js');
  let finish!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<{
    stdout: string;
    stderr: string;
    code: number;
  }>((resolve) => {
    finish = () => resolve({ stdout: '', stderr: '', code: 0 });
  });
  vi.spyOn(runner, 'gitRun').mockImplementation(() => {
    started();
    return pending;
  });
  const use = mod.withScanGitWorkspace(opts(), async (handle) => {
    void handle.run(['rev-parse', '--is-bare-repository']);
    await ready;
    throw new Error('callback failed');
  });
  const rejected = expect(use).rejects.toThrow('callback failed');
  await ready;
  let entered = false;
  const next = scratch.withTaskScratchWorkspace('owner', taskId, async () => {
    entered = true;
  });
  for (let turn = 0; turn < 10; turn++) await setImmediate();
  expect(entered).toBe(false);
  finish();
  await rejected;
  await next;
  expect(entered).toBe(true);
});

it.each(['.git', '.git/objects', '.git/objects/pack', '.git/objects/info'])(
  'refuses a link or non-directory at source %s before every run',
  async (rel) => {
    await mod.withScanGitWorkspace(opts(), async (handle) => {
      const target = path.join(root, 'source', rel);
      await rm(target, { recursive: true });
      await symlink(path.join(template, rel), target);
      await expect(handle.run(['cat-file', '-t', oid])).rejects.toThrow();
      await rm(target);
      await writeFile(target, 'not a directory');
      await expect(handle.run(['cat-file', '-t', oid])).rejects.toThrow();
    });
  },
);
it.each(['alternates', 'http-alternates'])(
  'rechecks source objects/info/%s after workspace creation',
  async (name) => {
    await mod.withScanGitWorkspace(opts(), async (handle) => {
      await writeFile(path.join(root, 'source/.git/objects/info', name), '/outside\n');
      await expect(handle.run(['cat-file', '-t', oid])).rejects.toThrow(name);
    });
  },
);
it('pins the worker-owned store and by-name source alternate', async () => {
  await chmod(root, 0o750);
  await chmod(path.join(root, 'source'), 0o700);
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await stat(store())).uid).toBe(process.getuid!());
    expect((await handle.run(['cat-file', '-t', oid])).stdout.trim()).toBe('commit');
    expect((await handle.run(['count-objects', '-v'])).stdout).toContain(
      `alternate: ${path.join(root, 'source/.git/objects')}`,
    );
  });
});
it('ignores a source commit graph even when its cached tree differs from the stored commit', async () => {
  const source = path.join(root, 'source');
  git(source, 'commit-graph', 'write', '--reachable');
  const graphPath = path.join(source, '.git/objects/info/commit-graph');
  const graph = await readFile(graphPath);
  const tree = git(source, 'rev-parse', 'HEAD^{tree}');
  const treeAt = graph.indexOf(Buffer.from(tree, 'hex'));
  expect(treeAt).toBeGreaterThan(0);
  graph.fill(0, treeAt, treeAt + 20);
  await chmod(graphPath, 0o600);
  await writeFile(graphPath, graph);
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    // Control proves Git actually consults the alternate's cached tree.
    expect(
      (
        await handle.run(['-c', 'core.commitGraph=true', 'log', '-1', '--format=%T', oid])
      ).stdout.trim(),
    ).toBe('0'.repeat(40));
    expect((await handle.run(['log', '-1', '--format=%T', oid])).stdout.trim()).toBe(tree);
    expect((await handle.run(['config', '--get', 'core.multiPackIndex'])).stdout.trim()).toBe(
      'false',
    );
  });
});
it('ignores replacement refs and grafts in the scan store', async () => {
  const original = git(path.join(root, 'source'), 'cat-file', '-p', oid);
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    const replacement = await handle.run(['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: Buffer.from(original.replace('fixture', 'replacement') + '\n'),
    });
    await handle.run(['update-ref', `refs/replace/${oid}`, replacement.stdout.trim()]);
    await mkdir(path.join(store(), 'info'));
    await writeFile(path.join(store(), 'info/grafts'), `${oid} ${oid}\n`);
    expect((await handle.run(['cat-file', '-p', oid])).stdout.trim()).toBe(original);
    expect((await handle.run(['rev-list', '--parents', oid])).stdout.trim()).toBe(oid);
  });
});

it.each(['scratch', 'store'])(
  'refuses a %s directory made group/other writable before a run',
  async (directory) => {
    await mod.withScanGitWorkspace(opts(), async (handle) => {
      await chmod(directory === 'scratch' ? path.dirname(store()) : store(), 0o777);
      await expect(handle.run(['cat-file', '-t', oid])).rejects.toThrow('non-private');
    });
  },
);
it('refuses writable scratch before creating Git metadata', async () => {
  await mkdir(path.dirname(store()), { recursive: true });
  await chmod(path.dirname(store()), 0o777);
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('non-private');
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses scratch another user owns before creating Git metadata', async () => {
  const uid = process.getuid!();
  const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
  try {
    await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('non-private');
  } finally {
    spy.mockRestore();
  }
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
});
it('creates its scratch directory private under a group-writable umask', async () => {
  const previous = process.umask(0o002);
  try {
    await mod.withScanGitWorkspace(opts(), async (handle) => {
      expect((await handle.run(['cat-file', '-t', oid])).code).toBe(0);
    });
  } finally {
    process.umask(previous);
  }
});
it('runs git through the held store after its name is replaced by another repository', async () => {
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['update-ref', 'refs/heads/held', oid])).code).toBe(0);
    await rename(store(), `${store()}.held`);
    git(root, 'init', '--bare', store());
    await chmod(store(), 0o700);
    git(store(), 'config', 'scan.planted', 'true');
    const result = await handle.run(['rev-parse', '--verify', 'refs/heads/held']);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(oid);
    expect((await handle.run(['config', '--get', 'scan.planted'])).code).toBe(1);
  });
});
it('overrides ambient config and lazy-fetch switches in the spawned Git environment', async () => {
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'git'),
    '#!/bin/sh\nprintf "%s\\n" "${GIT_CONFIG_NOSYSTEM-unset}" "${GIT_CONFIG_GLOBAL-unset}" "${GIT_NO_LAZY_FETCH-unset}"\n',
    { mode: 0o755 },
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'hostile-config'));
  vi.stubEnv('GIT_NO_LAZY_FETCH', '0');
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    const result = await handle.run(['config', '--list']);
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['1', '/dev/null', '1']);
  });
});

it.each([false, true])(
  'reads SHA-256 source objects (packed: %s) without source config',
  async (packed) => {
    const source = path.join(root, 'sha256');
    await cp(sha256Template, source, { recursive: true });
    const commit = sha256Oid;
    if (packed) git(source, 'gc');
    await rm(path.join(source, '.git/config'));
    for (let reopen = 0; reopen < 2; reopen++) {
      await mod.withScanGitWorkspace({ ...opts(), repositoryRoot: source }, async (handle) => {
        const result = await handle.run(['cat-file', '-t', commit]);
        expect(result.code).toBe(0);
        expect(result.stdout.trim()).toBe('commit');
      });
    }
  },
);
it('refuses mixed object-name widths', async () => {
  const objects = path.join(root, 'source/.git/objects');
  await mkdir(path.join(objects, 'aa'), { recursive: true });
  await writeFile(path.join(objects, 'aa', 'b'.repeat(62)), 'mixed');
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('mixed');
});
it('reads borrowed objects under a newline directory', async () => {
  const source = path.join(root, 'source\nimport');
  await rename(path.join(root, 'source'), source);
  await mod.withScanGitWorkspace({ ...opts(), repositoryRoot: source }, async (handle) => {
    const result = await handle.run(['cat-file', '-t', oid]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('commit');
  });
});

it('refuses reopening scratch with a different source object format', async () => {
  await mod.withScanGitWorkspace(opts(), async () => {});
  const before = await inventory(store());
  await expect(
    mod.withScanGitWorkspace({ ...opts(), repositoryRoot: sha256Template }, async () => {}),
  ).rejects.toThrow('format mismatch');
  expect(await inventory(store())).toEqual(before);
});
it('defaults an empty store to SHA-1 and refuses newly added SHA-256 objects on reopen', async () => {
  const source = path.join(root, 'empty');
  await mkdir(path.join(source, '.git/objects'), { recursive: true });
  expect(await mod.scanObjectFormat(source)).toBe('sha1');
  await mod.withScanGitWorkspace({ ...opts(), repositoryRoot: source }, async (handle) => {
    expect((await handle.run(['rev-parse', '--show-object-format'])).stdout.trim()).toBe('sha1');
  });
  await cp(path.join(sha256Template, '.git/objects'), path.join(source, '.git/objects'), {
    recursive: true,
  });
  await expect(
    mod.withScanGitWorkspace({ ...opts(), repositoryRoot: source }, async () => {}),
  ).rejects.toThrow('format mismatch');
});
it.each(['pack', 'idx'])('refuses mixed loose and %s widths', async (ext) => {
  await writeFile(
    path.join(root, 'source/.git/objects/pack', `pack-${'c'.repeat(64)}.${ext}`),
    'mixed',
  );
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('mixed');
});
it('bounds entries read across all object directories', async () => {
  expect(mod.SCAN_OBJECT_ENTRY_LIMIT).toBe(100_000);
  const source = path.join(root, 'bounded');
  const objects = path.join(source, '.git/objects');
  await mkdir(path.join(objects, 'aa'), { recursive: true });
  await mkdir(path.join(objects, 'bb'));
  await writeFile(path.join(objects, 'aa', '1'.repeat(38)), 'object');
  await writeFile(path.join(objects, 'bb', '2'.repeat(38)), 'object');
  expect(await mod.scanObjectFormat(source, 4)).toBe('sha1');
  await expect(mod.scanObjectFormat(source, 3)).rejects.toMatchObject({ code: 'EDIRENTRYLIMIT' });
});
it.each([
  ['/plain/é', '/plain/é'],
  ['/has"quote', '"/has\\"quote"'],
  ['/has\\slash', '"/has\\\\slash"'],
  ['"leading', '"\\"leading"'],
  ['/has\nline', '"/has\\012line"'],
  ['/has\t\r\x01\x7f', '"/has\\011\\015\\001\\177"'],
  ['/é\n', '"/\\303\\251\\012"'],
])('C-quotes alternates path %j', (input, expected) => {
  expect(mod.quoteAlternatePath(input)).toBe(expected);
});
