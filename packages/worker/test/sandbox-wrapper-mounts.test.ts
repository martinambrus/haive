import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as fsPromises from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildMountArgs,
  type DockerRunner,
  type DockerRunOpts,
  type DockerVolumeMount,
} from '../src/sandbox/docker-runner.js';
import { runInSandbox, type SandboxRunSpec } from '../src/sandbox/sandbox-runner.js';
import { resolveTaskAuthMounts } from '../src/sandbox/task-auth-volume.js';
import { getCliProviderMetadata } from '@haive/shared';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
}));

const VOLUME = 'haive_wrappers_mounts_test';
const SANDBOX_ROOT = '/haive/wrappers';
const WRAPPER = 'exec "$@"';
const TOKEN_FILE = '/haive/haive-integrations.token';
const CAPTURE_DIR = '/haive/cli-log';
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const ran = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'haive-wrapper-mounts-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** A runner that hands what docker would be given to `inspect`, while the run's files are still on disk. */
const recording = (inspect: (opts: DockerRunOpts) => void): DockerRunner =>
  ({
    run: async (opts: DockerRunOpts) => {
      inspect(opts);
      return ran;
    },
  }) as unknown as DockerRunner;

const run = (spec: SandboxRunSpec, docker: DockerRunner, extraMounts?: DockerVolumeMount[]) =>
  runInSandbox(spec, {
    image: 'test-image',
    docker,
    wrapperVolumeName: VOLUME,
    wrapperWorkerPath: root,
    ...(extraMounts ? { extraMounts } : {}),
  });

async function dockerGiven(
  spec: SandboxRunSpec,
  extraMounts?: DockerVolumeMount[],
): Promise<DockerRunOpts> {
  let given: DockerRunOpts | undefined;
  await run(
    spec,
    recording((opts) => (given = opts)),
    extraMounts,
  );
  return given!;
}

const full: SandboxRunSpec = {
  command: 'claude',
  args: ['-p', 'x'],
  wrapperContent: WRAPPER,
  extraFiles: [
    { containerPath: TOKEN_FILE, content: 'token' },
    { containerPath: '/haive/workdir/.env', content: '' },
  ],
  captureDir: { containerDir: CAPTURE_DIR, fileName: 'cli.log' },
};

/** The text of every file in the wrappers tree that a container started with these mounts can open. */
function readable(mounts: readonly DockerVolumeMount[]): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
    } else {
      out.push(readFileSync(path, 'utf8'));
    }
  };
  for (const mount of mounts) if (mount.source === VOLUME) walk(join(root, mount.subpath ?? ''));
  return out;
}

describe('the wrappers volume in a sandbox', () => {
  it('mounts the owned Claude policy outside the repository, read-only and with its bytes', async () => {
    const policyPath = '/haive/claude-policy/settings.json';
    const content = JSON.stringify({ permissions: { deny: ['Write(**/.claude/settings.json)'] } });
    await run(
      {
        command: 'claude',
        args: ['--settings', policyPath],
        extraFiles: [{ containerPath: policyPath, content }],
      },
      recording((opts) => {
        const mount = opts.mounts!.find((m) => m.target === policyPath)!;
        expect(mount.readOnly).toBe(true);
        expect(mount.source).toBe(VOLUME);
        expect(mount.target.startsWith('/haive/workdir/')).toBe(false);
        expect(readFileSync(join(root, mount.subpath!), 'utf8')).toBe(content);
        expect(buildMountArgs([mount]).some((arg) => arg.includes('readonly'))).toBe(true);
      }),
    );
  });

  it('requires root ownership for Gemini system policy and mounts it read-only', async () => {
    let started = false;
    const result = run(
      {
        command: 'gemini',
        args: [],
        extraFiles: [
          { containerPath: '/haive/gemini-policy/settings.json', content: '{}', rootOwned: true },
        ],
      },
      recording((opts) => {
        started = true;
        const mount = opts.mounts!.find((m) => m.target === '/haive/gemini-policy/settings.json')!;
        const stat = statSync(join(root, mount.subpath!));
        expect(stat.uid).toBe(0);
        expect(stat.mode & 0o777).toBe(0o444);
        expect(mount.readOnly).toBe(true);
      }),
    );
    if (process.getuid!() === 0) await result;
    else {
      await expect(result).rejects.toMatchObject({
        name: 'GeminiSettingsPreparationError',
        kind: 'system policy preparation failure',
        cause: { code: 'EPERM' },
      });
      expect(started).toBe(false);
    }
  });

  it('classifies a system-policy chown failure and refuses launch on every worker uid', async () => {
    const originalOpen = fsPromises.open;
    vi.spyOn(fsPromises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await originalOpen(...args);
      vi.spyOn(handle, 'chown').mockRejectedValue(
        Object.assign(new Error('private value'), { code: 'EPERM' }),
      );
      return handle;
    });
    const started = vi.fn();
    await expect(
      runInSandbox(
        {
          command: 'gemini',
          args: [],
          extraFiles: [
            { containerPath: '/haive/gemini-policy/settings.json', content: '{}', rootOwned: true },
          ],
        },
        {
          image: 'test-image',
          docker: recording(started),
          wrapperVolumeName: VOLUME,
          wrapperWorkerPath: root,
          taskId: 'task',
          invocationId: 'invocation',
        },
      ),
    ).rejects.toMatchObject({
      name: 'GeminiSettingsPreparationError',
      kind: 'system policy preparation failure',
      cause: { code: 'EPERM' },
    });
    expect(started).not.toHaveBeenCalled();
  });

  it('[S1] is never mounted whole', async () => {
    const { mounts } = await dockerGiven(full);
    expect(mounts!.filter((m) => m.source === VOLUME && !m.subpath)).toEqual([]);
  });

  it('[S1] is never mounted whole in the argv docker gets', async () => {
    const { mounts } = await dockerGiven(full);
    const args = buildMountArgs(mounts!);
    expect(args.some((arg) => arg.startsWith(`${VOLUME}:`))).toBe(false);
    const ofVolume = args.filter((arg) => arg.includes(`source=${VOLUME}`));
    expect(ofVolume.length).toBeGreaterThan(0);
    for (const arg of ofVolume) expect(arg).toContain('volume-subpath=');
  });

  it('[S1] is not mounted at all for a run with nothing to place in it, and the mounts of the caller are kept', async () => {
    const own: DockerVolumeMount = { source: '/host/repo', target: '/haive/workdir' };
    const { mounts } = await dockerGiven({ command: 'claude', args: ['-p'] }, [own]);
    expect(mounts).toEqual([own]);
  });

  it('[S2] gives the wrapper script, read-only, a mount of its own at the path the command points to', async () => {
    let given: DockerRunOpts | undefined;
    const result = await run(
      full,
      recording((opts) => (given = opts)),
    );
    const id = result.wrapperId!;
    expect(id).toMatch(new RegExp(`^${ID}$`));
    const path = `${SANDBOX_ROOT}/${id}/wrapper.sh`;
    expect(given!.mounts).toContainEqual({
      source: VOLUME,
      subpath: `${id}/wrapper.sh`,
      target: path,
      readOnly: true,
    });
    expect(given!.cmd).toEqual([path, '-p', 'x']);
    expect(result.resolvedCommand).toBe(path);
  });

  it('[S2] has the wrapper script, executable, behind that mount', async () => {
    let behind: { text: string; mode: number } | undefined;
    await run(
      full,
      recording((opts) => {
        const mount = opts.mounts!.find((m) => m.target.endsWith('/wrapper.sh'));
        expect(mount, 'the mount of the wrapper script').toBeDefined();
        const file = join(root, mount!.subpath!);
        behind = { text: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777 };
      }),
    );
    expect(behind).toEqual({ text: `#!/bin/bash\n${WRAPPER}\n`, mode: 0o755 });
  });

  it('[S3] mounts each extra file and the capture dir by subpath, as before', async () => {
    const { mounts } = await dockerGiven(full);
    const rest = mounts!.filter(
      (m) => m.source === VOLUME && m.subpath && !m.target.endsWith('/wrapper.sh'),
    );
    expect(rest).toEqual([
      {
        source: VOLUME,
        subpath: expect.stringMatching(new RegExp(`^${ID}/extra-0$`)),
        target: TOKEN_FILE,
        readOnly: true,
      },
      {
        source: VOLUME,
        subpath: expect.stringMatching(new RegExp(`^${ID}/extra-1$`)),
        target: '/haive/workdir/.env',
        readOnly: true,
      },
      {
        source: VOLUME,
        subpath: expect.stringMatching(new RegExp(`^${ID}$`)),
        target: CAPTURE_DIR,
        readOnly: false,
      },
    ]);
  });
});

describe('a private copy of an auth volume', () => {
  const auth = (target: string, source: string): DockerVolumeMount => ({
    source,
    target,
    readOnly: false,
    kind: 'auth',
    privateCopy: true,
  });
  const mounts = [auth('/home/node/.config/gemini', 'vol_0'), auth('/home/node/.gemini', 'vol_1')];
  const seed = (i: number, target: string) =>
    `cp -a '/haive/private-copy/${i}/.' '${target}/' 2>/dev/null || ` +
    `{ find '${target}/.' ! -name . -prune -exec rm -rf {} + && cp -a '/haive/private-copy/${i}/.' '${target}/'; } || ` +
    `{ echo 'haive: could not copy private home ${target}' >&2; exit 97; }; `;
  const seeds = seed(0, '/home/node/.config/gemini') + seed(1, '/home/node/.gemini');

  it('becomes a read-only source plus an exec tmpfs at the target', async () => {
    const given = await dockerGiven({ command: 'gemini', args: ['-p'] }, mounts);
    const owner = { uid: 1000, gid: 1000 };
    expect(given.mounts).toEqual([
      { source: 'vol_0', target: '/haive/private-copy/0', readOnly: true },
      { source: '', target: '/home/node/.config/gemini', tmpfs: true, tmpfsExec: owner },
      { source: 'vol_1', target: '/haive/private-copy/1', readOnly: true },
      { source: '', target: '/home/node/.gemini', tmpfs: true, tmpfsExec: owner },
    ]);
    expect(given.cmd).toEqual(['sh', '-c', `${seeds}exec "$@"`, 'sh', 'gemini', '-p']);
  });

  it('is copied before the run prelude', async () => {
    const given = await dockerGiven({ command: 'gemini', args: [], prelude: 'echo p; ' }, mounts);
    expect(given.cmd[2]).toBe(`${seeds}echo p; exec "$@"`);
  });

  it.each(['claude-code', 'antigravity'] as const)(
    'covers every auth volume of an agent run: %s',
    async (name) => {
      const executable = getCliProviderMetadata(name).defaultExecutable;
      const own = resolveTaskAuthMounts(name, 'task-g');
      const given = await dockerGiven({ command: executable, args: ['-p'] }, own);
      const owner = { uid: 1000, gid: 1000 };
      expect(given.mounts).toEqual(
        own.flatMap((m, i) => [
          { source: m.source, target: `/haive/private-copy/${i}`, readOnly: true },
          { source: '', target: m.target, tmpfs: true, tmpfsExec: owner },
        ]),
      );
      const copies = own.map((m, i) => seed(i, m.target)).join('');
      expect(given.cmd).toEqual(['sh', '-c', `${copies}exec "$@"`, 'sh', executable, '-p']);
    },
  );

  /** Runs the generated seed on real directories, with each command in `stubs` replaced on PATH. */
  async function runSeed(stubs: Record<string, string>) {
    const target = join(root, 'target');
    const given = await dockerGiven({ command: 'gemini', args: [] }, [auth(target, 'vol_0')]);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(target, { recursive: true });
    for (const [name, script] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    const command = given.cmd[2]!.replaceAll('/haive/private-copy/0', join(root, 'from'));
    return spawnSync('/bin/sh', ['-c', command, 'sh', 'true'], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: 'utf8',
    });
  }

  function writeSource(files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, 'from', path)), { recursive: true });
      writeFileSync(join(root, 'from', path), text);
    }
  }

  const tree = (dir: string) =>
    Object.fromEntries(
      (readdirSync(dir, { recursive: true }) as string[])
        .sort()
        .map((path) => [
          path,
          statSync(join(dir, path)).isDirectory() ? null : readFileSync(join(dir, path), 'utf8'),
        ]),
    );

  /** The first copy completes, then its source loses files and it reports failure, as a writer
   *  moving them mid-copy does. */
  const movedMidCopy = () =>
    `[ -e ${root}/failed ] && exec /bin/cp "$@"\n` +
    `/bin/cp "$@"\n` +
    `rm -r ${root}/from/plugins/old ${root}/from/.stale\n` +
    `: > ${root}/failed\n` +
    `exit 1`;

  const source = {
    '.credentials': 'c',
    '.stale': 's',
    '..two-dots': 't',
    'plugins/.hidden': 'h',
    'plugins/new/index.js': 'n',
    'plugins/old/index.js': 'o',
  };

  it('repeats a copy that fails once into an emptied home', async () => {
    writeSource(source);
    const shell = await runSeed({ cp: movedMidCopy() });
    expect(shell.status).toBe(0);
    expect(tree(join(root, 'target'))).toEqual(tree(join(root, 'from')));
    expect(Object.keys(tree(join(root, 'target')))).toEqual([
      '..two-dots',
      '.credentials',
      'plugins',
      'plugins/.hidden',
      'plugins/new',
      'plugins/new/index.js',
    ]);
  });

  it.each<[string, Record<string, string>]>([
    ['a copy keeps failing', { cp: 'exit 1' }],
    ['the home cannot be emptied', { cp: '/bin/cp "$@"; exit 1', rm: 'exit 1' }],
  ])('stops the run when %s', async (_why, stubs) => {
    writeSource(source);
    const shell = await runSeed(stubs);
    expect(shell.status).toBe(97);
    expect(shell.stderr).toContain('haive: could not copy private home');
  });

  it('leaves a run without one as it was', async () => {
    const own: DockerVolumeMount = {
      source: 'vol',
      target: '/home/node/.codex',
      readOnly: false,
      kind: 'auth',
    };
    const given = await dockerGiven({ command: 'codex', args: ['x'] }, [own]);
    expect(given.mounts).toEqual([own]);
    expect(given.cmd).toEqual(['codex', 'x']);
  });
});

describe('two runs at once', () => {
  const TOKENS = { A: 'token-of-the-first-run', B: 'token-of-the-second-run' } as const;
  type Who = keyof typeof TOKENS;

  /** Both runs are past their set-up, so both runs' files are on disk, when each is asked what it could open. */
  async function bothInFlight(): Promise<{ seen: Record<Who, string[]>; whole: string[] }> {
    const arrived: DockerRunOpts[] = [];
    const seen: Partial<Record<Who, string[]>> = {};
    let whole: string[] = [];
    let release!: () => void;
    const together = new Promise<void>((resolve) => (release = resolve));
    const docker = {
      run: async (opts: DockerRunOpts) => {
        arrived.push(opts);
        if (arrived.length === 2) {
          for (const one of arrived) seen[one.env!.WHO as Who] = readable(one.mounts ?? []);
          whole = readable([{ source: VOLUME, target: SANDBOX_ROOT, readOnly: true }]);
          release();
        }
        await together;
        return ran;
      },
    } as unknown as DockerRunner;
    const spec = (who: Who): SandboxRunSpec => ({
      ...full,
      env: { WHO: who },
      wrapperContent: `# ${who}\n${WRAPPER}`,
      extraFiles: [{ containerPath: TOKEN_FILE, content: TOKENS[who] }],
    });
    await Promise.all([run(spec('A'), docker), run(spec('B'), docker)]);
    return { seen: seen as Record<Who, string[]>, whole };
  }

  const holds = (files: string[], text: string) => files.some((file) => file.includes(text));

  it("[S4] cannot open one another's token, each its own", async () => {
    const { seen } = await bothInFlight();
    expect(holds(seen.A, TOKENS.A)).toBe(true);
    expect(holds(seen.B, TOKENS.B)).toBe(true);
    expect(holds(seen.A, TOKENS.B)).toBe(false);
    expect(holds(seen.B, TOKENS.A)).toBe(false);
  });

  it("[S4] cannot open one another's wrapper script, each its own", async () => {
    const { seen } = await bothInFlight();
    expect(holds(seen.A, '# A\n')).toBe(true);
    expect(holds(seen.B, '# B\n')).toBe(true);
    expect(holds(seen.A, '# B\n')).toBe(false);
    expect(holds(seen.B, '# A\n')).toBe(false);
  });

  it('[S4] the check finds both tokens through a mount of the whole volume', async () => {
    const { whole } = await bothInFlight();
    expect(holds(whole, TOKENS.A)).toBe(true);
    expect(holds(whole, TOKENS.B)).toBe(true);
  });
});

describe('Codex credential teardown', () => {
  it.each([false, true])('mirrors after the agent exits (spawn failure: %s)', async (fail) => {
    const calls: DockerRunOpts[] = [];
    const docker = {
      volumeExists: async () => true,
      run: async (opts: DockerRunOpts) => {
        calls.push(opts);
        if (opts.user === 'node' && fail) throw new Error('spawn failed');
        return ran;
      },
    } as unknown as DockerRunner;
    const result = run(
      { command: 'codex', args: [] },
      docker,
      resolveTaskAuthMounts('codex', 'task-teardown'),
    );
    if (fail) await expect(result).rejects.toThrow('spawn failed');
    else await expect(result).resolves.toMatchObject({ exitCode: 0 });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.image).toBe('test-image');
    expect(calls[0]?.cmd[2]).toContain('flock -x -n -E 93 9');
    expect(calls[0]?.cmd[2]).toContain('mcp');
    expect(calls[0]?.mounts).toEqual([
      {
        source: resolveTaskAuthMounts('codex', 'task-teardown')[0]?.source,
        target: '/auth',
        readOnly: false,
      },
    ]);
    expect(calls[1]?.user).toBe('node');
    expect(calls[2]?.cmd[2]).toContain('.auth-mirror-XXXXXX');
    expect(calls[2]?.mounts?.[0]?.source).toBe(
      resolveTaskAuthMounts('codex', 'task-teardown')[0]?.source,
    );
  });
});

it('finally never recreates a removed Codex task volume', async () => {
  const docker = recording(() => {});
  docker.volumeExists = vi.fn().mockResolvedValue(false);
  const calls = vi.spyOn(docker, 'run');
  await run(
    { command: 'codex', args: [] },
    docker,
    resolveTaskAuthMounts('codex', 'removed-fixture'),
  );
  expect(docker.volumeExists).toHaveBeenCalled();
  expect(calls).toHaveBeenCalledTimes(2);
});

it('refreshes with the run wrapper and private provider environment', async () => {
  const calls: DockerRunOpts[] = [];
  const docker = recording((opts) => calls.push(opts));
  docker.volumeExists = async () => true;
  const env = {
    HTTPS_PROXY: 'https://proxy.invalid',
    NODE_EXTRA_CA_CERTS: '/etc/provider.pem',
    PATH: '/custom/bin',
  };
  await run(
    { command: 'codex', args: [], env, wrapperContent: 'exec codex "$@"' },
    docker,
    resolveTaskAuthMounts('codex', 'wrapped'),
  );
  const [helper, agent] = calls;
  const wrapper = agent!.mounts!.find((m) => m.target.endsWith('wrapper.sh'))!;
  expect(helper!.mounts).toContainEqual(wrapper);
  expect(helper!.cmd[2]).toContain(wrapper.target);
  expect(helper!.privateEnvNames).toContain('HAIVE_CODEX_ENV');
  expect(JSON.parse(helper!.env!.HAIVE_CODEX_ENV!)).toMatchObject(env);
  expect(helper!.env!.PATH).toBeUndefined();
});
it('allows renewal to finish but cancels before an agent can start', async () => {
  const stop = new AbortController();
  const calls: DockerRunOpts[] = [];
  const docker = recording((opts) => {
    calls.push(opts);
    stop.abort();
  });
  docker.volumeExists = async () => true;
  await expect(
    run(
      { command: 'codex', args: [], signal: stop.signal },
      docker,
      resolveTaskAuthMounts('codex', 'stop'),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls[0]!.signal).toBeUndefined();
  expect(calls.some((o) => o.user === 'node')).toBe(false);
});

it.each([true, false])(
  'keeps the claims token off argv and all shared files (interactive=%s)',
  async (interactive) => {
    const secret = 'v1.private.canary';
    await run(
      {
        command: 'cli',
        args: [],
        interactive,
        stdinInitial: interactive ? 'steer\n' : undefined,
        stdinPrompt: interactive ? undefined : 'prompt',
        extraFiles: [
          {
            containerPath: '/haive/claims/token',
            content: '',
            private: true,
            stdinToken: () => secret,
          },
        ],
      },
      recording((opts) => {
        expect(readable(opts.mounts!)).toEqual([]);
        expect(opts.mounts).toContainEqual(
          expect.objectContaining({ target: '/haive/claims', tmpfs: true }),
        );
        expect(JSON.stringify([opts.cmd, opts.env])).not.toContain(secret);
        const input = interactive ? opts.stdinInitial : opts.stdinPrompt;
        const prompt = interactive ? 'steer\n' : 'prompt';
        expect(input).toBe(secret + '\n' + prompt);
        // Run the bootstrap without Docker. The CLI stand-in must see only the original input.
        const path = join(root, 'token');
        const script = opts.cmd[2]!.replace('/haive/claims/token', path);
        const child = spawnSync('/bin/sh', ['-c', script, 'sh', 'cat'], {
          input,
          encoding: 'utf8',
        });
        expect(child.status).toBe(0);
        expect(child.stdout).toBe(prompt);
        expect(child.stderr).toBe('');
        expect(readFileSync(path, 'utf8')).toBe(secret);
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }),
    );
  },
);
