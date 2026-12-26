import { randomBytes } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  lstatSync,
  rmSync,
  readdirSync,
} from 'node:fs';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mergeCliMcpIntoTaskVolume,
  resolveTaskAuthMounts,
  usesPrivateAuthCopy,
} from '../src/sandbox/task-auth-volume.js';
import { expandPrivateCopies, runInSandbox } from '../src/sandbox/sandbox-runner.js';
import {
  CODEX_RESEED_FAILED,
  codexCredentialScript,
  codexLoginBusy,
  mirrorCodexCredentials,
  ensureCodexCredentials,
} from '../src/sandbox/codex-credentials.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';

const warnings = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared', async (original) => {
  const real = await original<typeof import('@haive/shared')>();
  const child = real.logger.child({});
  child.warn = warnings;
  return { ...real, logger: Object.assign(Object.create(real.logger), { child: () => child }) };
});
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 't907b-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return root;
}
function script(mode: 'ensure' | 'mirror', root: string) {
  return spawnSync('sh', ['-c', codexCredentialScript(mode, root)], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
}

describe('Codex agent home', () => {
  it('uses a private home and a writable credential subpath without changing terminal policy', () => {
    const mounts = resolveTaskAuthMounts('codex', 'task-private');
    expect(usesPrivateAuthCopy('codex')).toBe(false);
    expect(mounts[0]?.privateCopy).toBe(true);
    expect(mounts[0]?.codexSharedCredentials).toBe(true);
    expect(mounts[1]).toMatchObject({
      source: mounts[0]?.source,
      subpath: '.haive-cred',
      target: '/haive/codex-cred',
      readOnly: false,
    });
    expect(resolveTaskAuthMounts('claude-code', 'task-private')[0]?.privateCopy).toBe(true);
  });
  it('links only the login after copying the private home', () => {
    const { seed, mounts } = expandPrivateCopies(resolveTaskAuthMounts('codex', 'task-private'));
    expect(seed).toContain('ln -s');
    expect(seed).toContain('haive: could not copy private home /home/node/.codex');
    expect(seed).toContain('/haive/codex-cred/auth.json');
    expect(seed).toContain('/haive/codex-cred/auth.lock');
    expect(seed.indexOf('ln -s')).toBeGreaterThan(seed.indexOf('cp -a'));
    expect(mounts.find((m) => m.subpath === '.haive-cred')?.readOnly).toBe(false);
  });
  it('skips the agent-writable credential directory during private copy', () => {
    const root = fixture();
    const source = join(root, 'source');
    const target = join(root, 'home');
    mkdirSync(source);
    mkdirSync(target);
    mkdirSync(join(source, '.haive-cred'));
    writeFileSync(join(source, '.haive-cred/poison'), 'unreadable', { mode: 0 });
    writeFileSync(join(source, 'config.toml'), 'settings');
    const mounts = resolveTaskAuthMounts('codex', 'fixture').map((m) =>
      m.privateCopy ? { ...m, target } : m,
    );
    const seed = expandPrivateCopies(mounts).seed.replaceAll(
      '/haive/private-copy/0/.',
      source + '/.',
    );
    const result = spawnSync('sh', ['-c', seed], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(target, 'config.toml'), 'utf8')).toBe('settings');
    expect(seed).toContain('! -name .haive-cred');
  });
  it('seeds only once and preserves mtime', () => {
    const root = fixture();
    writeFileSync(join(root, 'auth.json'), 'first');
    utimesSync(join(root, 'auth.json'), 100, 100);
    expect(script('ensure', root).status).toBe(0);
    const shared = join(root, '.haive-cred/auth.json');
    expect(readFileSync(shared, 'utf8')).toBe('first');
    expect(lstatSync(shared).mtimeMs).toBe(100000);
    writeFileSync(join(root, 'auth.json'), 'second');
    utimesSync(join(root, 'auth.json'), 50, 50);
    expect(script('ensure', root).status).toBe(0);
    expect(readFileSync(shared, 'utf8')).toBe('first');
    if (process.getuid?.() === 0) {
      const owned = spawnSync('sh', ['-c', codexCredentialScript('ensure', root)], {
        encoding: 'utf8',
      });
      expect(owned.status).toBe(0);
      expect(lstatSync(join(root, '.haive-cred')).uid).toBe(1000);
    }
  });
  it('D1 ensure never removes absent credential paths', () => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    writeFileSync(
      join(root, 'bin/rm'),
      `#!/bin/sh\nprintf '%s\\n' "$@" >> '${root}/rm-args'\nexec /bin/rm "$@"\n`,
      { mode: 0o755 },
    );
    expect(script('ensure', root).status).toBe(0);
    const removed = readFileSync(join(root, 'rm-args'), 'utf8').trim().split('\n');
    expect(removed).toContain(join(root, '.auth-seed-*'));
    expect.soft(removed).not.toContain(join(root, '.haive-cred/auth.json'));
    expect.soft(removed).not.toContain(join(root, '.haive-cred/auth.lock'));
  });
  it('D1 ensure preserves a regular auth.lock and its inode', () => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    const lock = join(root, '.haive-cred/auth.lock');
    writeFileSync(lock, 'held lock');
    const before = lstatSync(lock);
    expect(script('ensure', root).status).toBe(0);
    expect(lstatSync(lock).ino).toBe(before.ino);
    expect(readFileSync(lock, 'utf8')).toBe('held lock');
  });
  it('reseeds strictly newer root credentials atomically over a planted link', () => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    const rotated = randomBytes(32).toString('hex');
    writeFileSync(join(root, 'auth.json'), rotated);
    utimesSync(join(root, 'auth.json'), 200, 200);
    const victim = join(root, 'config.toml');
    writeFileSync(victim, 'unchanged');
    utimesSync(victim, 100, 100);
    symlinkSync(victim, join(root, '.haive-cred/auth.json'));
    expect(script('ensure', root).status).toBe(0);
    expect(readFileSync(victim, 'utf8')).toBe('unchanged');
    expect(lstatSync(join(root, '.haive-cred/auth.json')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(root, '.haive-cred/auth.json'), 'utf8')).toBe(rotated);
    expect(lstatSync(join(root, '.haive-cred/auth.json')).mtimeMs).toBe(200000);
  });
  it('reseeds an existing older shared regular file', () => {
    const root = fixture();
    writeFileSync(join(root, 'auth.json'), randomBytes(32));
    utimesSync(join(root, 'auth.json'), 100, 100);
    expect(script('ensure', root).status).toBe(0);
    const rotated = randomBytes(32).toString('hex');
    writeFileSync(join(root, 'auth.json'), rotated);
    utimesSync(join(root, 'auth.json'), 200, 200);
    expect(script('ensure', root).status).toBe(0);
    expect(readFileSync(join(root, '.haive-cred/auth.json'), 'utf8')).toBe(rotated);
  });
  it('seed cannot follow a link planted during the copy', () => {
    const root = fixture();
    const victim = join(root, 'config.toml');
    writeFileSync(victim, 'unchanged');
    writeFileSync(join(root, 'auth.json'), randomBytes(32));
    writeFileSync(
      join(root, 'bin/cp'),
      `#!/bin/sh\nln -sf '${victim}' '${root}/.haive-cred/auth.json'\nexec /bin/cp "$@"\n`,
      { mode: 0o755 },
    );
    script('ensure', root);
    expect(readFileSync(victim, 'utf8')).toBe('unchanged');
    expect(codexCredentialScript('ensure')).toContain('chown -h');
  });
  it.each(['link', 'file'])('refuses a credential directory that is a %s', (kind) => {
    const root = fixture();
    if (kind === 'link') symlinkSync(root, join(root, '.haive-cred'));
    else writeFileSync(join(root, '.haive-cred'), 'bad');
    expect(script('ensure', root).status).not.toBe(0);
  });
  it.each([
    ['newer', 200, 'shared'],
    ['older', 50, 'root'],
    ['equal', 100, 'root'],
  ] as const)('mirror handles %s mtime', (_, time, expected) => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    writeFileSync(join(root, 'auth.json'), 'root');
    writeFileSync(join(root, '.haive-cred/auth.json'), 'shared');
    utimesSync(join(root, 'auth.json'), 100, 100);
    utimesSync(join(root, '.haive-cred/auth.json'), time, time);
    expect(script('mirror', root).status).toBe(0);
    expect(readFileSync(join(root, 'auth.json'), 'utf8')).toBe(expected);
    expect(lstatSync(join(root, 'auth.json')).mtimeMs).toBe(
      (expected === 'shared' ? time : 100) * 1000,
    );
  });
  it.each(['root', 'shared'] as const)('refuses links and FIFOs at %s', (which) => {
    for (const kind of ['link', 'fifo']) {
      const root = fixture();
      mkdirSync(join(root, '.haive-cred'));
      const target = join(root, which === 'root' ? 'auth.json' : '.haive-cred/auth.json');
      if (kind === 'link') symlinkSync('/dev/null', target);
      else spawnSync('mkfifo', [target]);
      expect(script('mirror', root).status).not.toBe(0);
    }
  });
  it.each(['link', 'fifo'])(
    'mirror safely snapshots a source swapped to a %s and sweeps killed-helper temps',
    (kind) => {
      const root = fixture();
      mkdirSync(join(root, '.haive-cred'));
      writeFileSync(join(root, '.haive-cred/auth.json'), randomBytes(32));
      writeFileSync(join(root, '.auth-mirror-orphan'), 'orphan');
      const swap =
        kind === 'link'
          ? `ln -s /dev/null '${root}/.haive-cred/auth.json'`
          : `mkfifo '${root}/.haive-cred/auth.json'`;
      writeFileSync(
        join(root, 'bin/cp'),
        `#!/bin/sh\nrm '${root}/.haive-cred/auth.json'\n${swap}\nexec /bin/cp "$@"\n`,
        { mode: 0o755 },
      );
      const result = spawnSync('sh', ['-c', codexCredentialScript('mirror', root)], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
      });
      expect(result.status).toBe(91);
      expect(readdirSync(root).filter((n) => n.startsWith('.auth-mirror-'))).toEqual([]);
      expect(codexCredentialScript('mirror')).toContain('flock -x');
    },
  );
  it('holds the mirror lock while snapshotting credentials', () => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    writeFileSync(join(root, '.haive-cred/auth.json'), randomBytes(32));
    writeFileSync(
      join(root, 'bin/cp'),
      `#!/bin/sh\nif flock -n '${root}/.auth-mirror.lock' true; then exit 92; fi\nexec /bin/cp "$@"\n`,
      { mode: 0o755 },
    );
    expect(script('mirror', root).status).toBe(0);
  });
  it('MCP reconciliation reseeds after all root-side Codex commands', async () => {
    const run = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false });
    await mergeCliMcpIntoTaskVolume(
      'order-fixture',
      'codex',
      'test-image',
      [{ name: 'fixture', command: 'node', args: [] }],
      { volumeExists: async () => true, run } as unknown as DockerRunner,
    );
    expect(run.mock.calls[0]![0].cmd[2]).toContain('.auth-mirror-XXXXXX');
    const command = run.mock.calls[0]![0].cmd[2] as string;
    expect(run).toHaveBeenCalledTimes(1);
    expect(command.match(/flock -x -n -E 93 9/g)).toHaveLength(1);
    expect(command.indexOf('flock -x -n -E 93 9')).toBeLessThan(
      command.indexOf('.auth-mirror-XXXXXX'),
    );
    expect(command.indexOf("'mcp' 'add'")).toBeGreaterThan(command.indexOf('.auth-mirror-XXXXXX'));
    expect(command.indexOf('.auth-seed-XXXXXX')).toBeGreaterThan(command.indexOf("'mcp' 'add'"));
  });
  it('mirror failures only warn', async () => {
    const runner = {
      run: vi.fn().mockRejectedValue(new Error('helper unavailable')),
    } as unknown as DockerRunner;
    warnings.mockClear();
    await expect(mirrorCodexCredentials('fixture-volume', runner)).resolves.toBe(false);
    expect(warnings).toHaveBeenCalledWith(
      expect.objectContaining({ volume: 'fixture-volume' }),
      'failed to mirror Codex credentials',
    );
  });
});

it('structural mirror refusal is distinct from a transient failure', async () => {
  warnings.mockClear();
  const run = vi.fn().mockResolvedValue({
    exitCode: 91,
    stdout: '',
    stderr: 'fixture refusal',
    durationMs: 0,
    timedOut: false,
  });
  expect(await mirrorCodexCredentials('fixture-volume', { run } as unknown as DockerRunner)).toBe(
    'structural',
  );
  expect(warnings).toHaveBeenCalledWith(
    { volume: 'fixture-volume', exitCode: 91, stderr: 'fixture refusal', timedOut: false },
    'failed to mirror Codex credentials',
  );
});

it('E1 failed mirror prevents any MCP command', async () => {
  const run = vi
    .fn()
    .mockResolvedValue({ exitCode: 125, stderr: 'unavailable', stdout: '', timedOut: false });
  await expect(
    mergeCliMcpIntoTaskVolume('E1-fail', 'codex', 'test-image', [], {
      volumeExists: async () => true,
      run,
    } as unknown as DockerRunner),
  ).rejects.toThrow('credential mirror failed');
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]![0].cmd[2]).toContain('.auth-mirror-XXXXXX');
});
it.each(['link', 'fifo'])('E2 mirror ignores a non-regular auth.lock (%s)', (kind) => {
  const root = fixture();
  mkdirSync(join(root, '.haive-cred'));
  writeFileSync(join(root, '.haive-cred/auth.json'), 'new');
  const lock = join(root, '.haive-cred/auth.lock');
  if (kind === 'link') symlinkSync('/dev/null', lock);
  else expect(spawnSync('mkfifo', [lock]).status).toBe(0);
  expect(script('mirror', root).status).toBe(0);
  expect(readFileSync(join(root, 'auth.json'), 'utf8')).toBe('new');
});
it('E3 ln refuses a directory link planted at publication', () => {
  const root = fixture();
  const victim = join(root, 'victim');
  mkdirSync(victim);
  writeFileSync(join(root, 'auth.json'), 'credential');
  writeFileSync(
    join(root, 'bin/ln'),
    `#!/bin/sh\n/bin/ln -s '${victim}' '${root}/.haive-cred/auth.json'\nexec /bin/ln "$@"\n`,
    { mode: 0o755 },
  );
  script('ensure', root);
  expect(readdirSync(victim)).toEqual([]);
});
it.each(['dangling', 'newer'])('E4 reseed replaces a %s link', (kind) => {
  const root = fixture();
  mkdirSync(join(root, '.haive-cred'));
  writeFileSync(join(root, 'auth.json'), 'credential');
  utimesSync(join(root, 'auth.json'), 100, 100);
  const victim = join(root, 'victim');
  if (kind === 'newer') {
    writeFileSync(victim, 'unchanged');
    utimesSync(victim, 200, 200);
  }
  symlinkSync(victim, join(root, '.haive-cred/auth.json'));
  expect(script('ensure', root).status).toBe(0);
  expect(lstatSync(join(root, '.haive-cred/auth.json')).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(root, '.haive-cred/auth.json'), 'utf8')).toBe('credential');
});
it('E5 ensure logs bounded diagnostics before failing preparation', async () => {
  warnings.mockClear();
  const stderr = 'x'.repeat(700);
  await expect(
    ensureCodexCredentials('fixture-volume', {
      run: vi.fn().mockResolvedValue({ exitCode: 125, stderr, timedOut: true }),
    } as unknown as DockerRunner),
  ).rejects.toThrow('preparation failed');
  expect(warnings).toHaveBeenCalledWith(
    expect.objectContaining({
      volume: 'fixture-volume',
      exitCode: 125,
      stderr: stderr.slice(-500),
      timedOut: true,
    }),
    'failed to prepare Codex credentials',
  );
});
it.each(['ensure', 'mirror'] as const)(
  'E6 %s holds the shared lock and sweeps both temp families',
  (mode) => {
    const root = fixture();
    mkdirSync(join(root, '.haive-cred'));
    writeFileSync(
      join(root, mode === 'ensure' ? 'auth.json' : '.haive-cred/auth.json'),
      'credential',
    );
    for (const prefix of ['seed', 'mirror'])
      writeFileSync(join(root, `.auth-${prefix}-orphan`), 'credential');
    writeFileSync(
      join(root, 'bin/cp'),
      `#!/bin/sh\nif flock -n '${root}/.auth-mirror.lock' true; then exit 92; fi\nexec /bin/cp "$@"\n`,
      { mode: 0o755 },
    );
    expect(script(mode, root).status).toBe(0);
    expect(readdirSync(root).filter((n) => /^\.auth-(seed|mirror)-/.test(n))).toEqual([]);
  },
);

it.each(
  ['auth.json', 'auth.lock'].flatMap((file) =>
    ['directory', 'fifo', 'link'].map((kind) => ({ file, kind })),
  ),
)('N2/N3 ensure repairs $kind at $file without root credentials', ({ file, kind }) => {
  const root = fixture();
  mkdirSync(join(root, '.haive-cred'));
  const path = join(root, '.haive-cred', file);
  if (kind === 'directory') mkdirSync(path);
  if (kind === 'fifo') expect(spawnSync('mkfifo', [path]).status).toBe(0);
  if (kind === 'link') symlinkSync(join(root, 'absent'), path);
  expect(script('ensure', root).status, kind).toBe(0);
  expect(readdirSync(join(root, '.haive-cred'))).not.toContain(file);
  expect(script('mirror', root).status, kind).toBe(0);
});

it('N4 bounds stderr on failed mirror exits and reports timeouts', async () => {
  for (const [exitCode, timedOut] of [
    [91, false],
    [125, false],
    [0, true],
  ] as const) {
    warnings.mockClear();
    const stderr = 'x'.repeat(700) + 'fixture-tail';
    const run = vi
      .fn()
      .mockResolvedValue({ exitCode, timedOut, stderr, stdout: '', durationMs: 0 });
    await mirrorCodexCredentials('fixture-volume', { run } as unknown as DockerRunner);
    expect(warnings).toHaveBeenCalledWith(
      { volume: 'fixture-volume', exitCode, timedOut, stderr: stderr.slice(-500) },
      'failed to mirror Codex credentials',
    );
  }
});

it('N6 merges the same surface again after a clear reseed fails', async () => {
  const ok = { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
  const run = vi.fn().mockResolvedValue(ok);
  const runner = { volumeExists: async () => true, run } as unknown as DockerRunner;
  const servers = [{ name: 'fixture', command: 'node', args: [] }];
  await mergeCliMcpIntoTaskVolume('n6-reseed', 'codex', 'test-image', servers, runner);
  run.mockResolvedValueOnce({ ...ok, exitCode: CODEX_RESEED_FAILED });
  await expect(
    mergeCliMcpIntoTaskVolume('n6-reseed', 'codex', 'test-image', [], runner),
  ).rejects.toThrow('credential directory preparation failed');
  const before = run.mock.calls.length;
  await mergeCliMcpIntoTaskVolume('n6-reseed', 'codex', 'test-image', servers, runner);
  expect(run.mock.calls.length).toBe(before + 1);
  expect(run.mock.calls[before]![0].cmd[2]).toContain("'mcp' 'add'");
});

const now = Math.floor(Date.now() / 1000);
function login(seconds?: number) {
  const part = () => randomBytes(24).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: now + (seconds ?? 0) })).toString('base64url');
  return JSON.stringify({
    tokens: {
      ['access' + '_token']: seconds === undefined ? part() : [part(), payload, part()].join('.'),
      ['refresh' + '_token']: part(),
    },
    last_refresh: new Date(0).toISOString(),
  });
}

// Run the helper exactly as sent to Docker, replacing the mount and the CLI only.
// The stub probes the flock independently and writes through the same link as Codex.
function dispatchFixture(initial?: string, behavior = 'rotate', taskId = 't984') {
  const root = fixture();
  const shared = join(root, '.haive-cred/auth.json');
  const mirrored = join(root, 'auth.json');
  const fresh = login(3600);
  const atStart: boolean[] = [];
  mkdirSync(join(root, '.haive-cred'));
  if (initial) writeFileSync(shared, initial);
  writeFileSync(join(root, 'fresh'), fresh);
  writeFileSync(join(root, 'calls'), '');
  writeFileSync(join(root, 'bin/runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
set -eu
flock -n "$ROOT/.auth-mirror.lock" true && exit 80
echo "$1 $2" >> "$ROOT/calls"
case "$2" in
  list)
    test -L "$CODEX_HOME/auth.json"
    test "$CODEX_HOME/auth.json" -ef "$ROOT/.haive-cred/auth.json"
    cat "$ROOT/fresh" >&2
    case "$BEHAVIOR" in
      fail) exit 7;;
      unchanged) exit 0;;
      rotate) cat "$ROOT/fresh" > "$CODEX_HOME/auth.json";;
    esac;;
  add)
    cmp -s "$ROOT/auth.json" "$ROOT/.haive-cred/auth.json"
    cat "$ROOT/fresh" > "$ROOT/auth.json"
    exit 1;;
  *) exit 81;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, 'clock.cjs'),
    `
let time = ${now}000 + Number(process.env.OFFSET);
Date.now = () => time;
global.setTimeout = (cb, ms) => {
  require('node:fs').appendFileSync(process.env.ROOT+'/calls','wait '+ms+'\\n');
  time += ms;
  queueMicrotask(cb);
};
`,
  );
  // Match the agent uid even in a root-run worker test container.
  if (process.getuid?.() === 0)
    expect(spawnSync('chown', ['-R', '1000:1000', root]).status).toBe(0);
  let offset = 0;
  let hold: (() => Promise<void>) | undefined;
  let loseMirror = false;
  const verdicts: string[] = [];
  let starts = 0;
  let checks = 0;
  const docker = {
    volumeExists: async () => true,
    async run(opts: DockerRunOpts) {
      const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 0 };
      if (opts.user === 'node') {
        starts++;
        await hold?.();
        if (initial && behavior === 'rotate')
          atStart.push(
            readFileSync(shared, 'utf8') === fresh && readFileSync(mirrored, 'utf8') === fresh,
          );
        return ok;
      }
      const target = opts.mounts![0]!.target;
      if (loseMirror && opts.image !== 'test-image') return { ...ok, exitCode: 125 };
      if (opts.image === 'test-image' && target === '/auth') {
        checks++;
        expect(opts.timeoutMs).toBe(60_000);
        if (behavior === 'timeout') return { ...ok, timedOut: true };
      }
      const body =
        target === '/auth'
          ? opts.cmd[2]!.replace("root='/auth'", "root='" + root + "'")
          : opts.cmd[2]!.replaceAll(target, root);
      return promisify(execFile)('sh', ['-c', body], {
        timeout: 5000,
        env: {
          PATH: `${root}/bin:${process.env.PATH}`,
          ROOT: root,
          BEHAVIOR: behavior,
          OFFSET: String(offset),
          TMPDIR: root,
          NODE_OPTIONS: '--require=' + join(root, 'clock.cjs'),
        },
      })
        .then(
          ({ stdout, stderr }) => ({ ...ok, stdout, stderr }),
          (err) => ({ ...ok, exitCode: err.code, stdout: err.stdout, stderr: err.stderr }),
        )
        .then((result) => {
          if (target === '/auth' && (opts.image === 'test-image' || opts.pull === 'never')) {
            verdicts.push(result.stdout.trim());
            expect(result.stdout.trim()).toMatch(/^(?:(?:skip|refreshed|wait|due)(?: -?\d+)?)?$/);
          } else expect(result.stdout).toBe('');
          if (target === '/auth') expect(result.stderr).toBe('');
          return result;
        });
    },
  } as unknown as DockerRunner;
  const dispatch = (cli: 'codex' | 'gemini' = 'codex', timeoutMs?: number) =>
    runInSandbox(
      { command: cli, args: [], timeoutMs },
      { image: 'test-image', docker, extraMounts: resolveTaskAuthMounts(cli, taskId) },
    );
  return {
    root,
    atStart,
    shared,
    mirrored,
    fresh,
    docker,
    dispatch,
    verdicts,
    advance: (ms: number) => {
      offset += ms;
    },
    dropMirror: () => {
      loseMirror = true;
    },
    hold: (fn?: () => Promise<void>) => {
      hold = fn;
    },
    counts: () => ({ starts, checks, calls: readFileSync(join(root, 'calls'), 'utf8') }),
  };
}

describe('T984 pre-start refresh', () => {
  it('serializes two due dispatches and mirrors the rotation before either agent starts', async () => {
    const f = dispatchFixture(login(60));
    const pickups = await Promise.allSettled([f.dispatch(), f.dispatch()]);
    const deferred = pickups.filter((p) => p.status === 'rejected');
    expect(deferred.length).toBeLessThanOrEqual(1);
    for (const result of deferred) {
      expect(result.reason).toMatchObject({ name: 'CodexLoginBusyError' });
      await f.dispatch();
    }
    expect(f.counts()).toEqual({ starts: 2, checks: 2 + deferred.length, calls: 'mcp list\n' });
    expect(f.atStart).toEqual([true, true]);
    expect(lstatSync(f.mirrored).mtimeMs).toBe(lstatSync(f.shared).mtimeMs);
  });
  it('waits only to the 60 second threshold inside five minutes', async () => {
    const f = dispatchFixture(login(300));
    await expect(f.dispatch()).rejects.toMatchObject({
      name: 'CodexLoginBusyError',
      retryAfterMs: 240_000,
    });
    expect(f.counts()).toEqual({ starts: 0, checks: 1, calls: '' });
    expect(readdirSync(f.root).some((n) => n.startsWith('.haive-codex-run-'))).toBe(false);
    f.advance(240_000);
    await f.dispatch();
    expect(f.counts()).toEqual({ starts: 1, checks: 2, calls: 'mcp list\n' });
  });
  it.each(['unchanged', 'fail', 'timeout'])(
    'blocks launch on %s for an expired login',
    async (behavior) => {
      const f = dispatchFixture(login(-60), behavior);
      // Neither a nonzero mcp exit nor an unchanged token distinguishes
      // refusal from an unreachable provider. Do not prescribe a new login.
      await expect(f.dispatch()).rejects.toMatchObject({
        name: 'Error',
        message: 'Codex credential refresh failed',
      });
      expect(f.counts()).toEqual({
        starts: 0,
        checks: 1,
        calls: behavior === 'timeout' ? '' : 'mcp list\n',
      });
    },
  );
  it('skips missing, opaque and fresh logins regardless of last_refresh', async () => {
    for (const initial of [undefined, login(), login(301)]) {
      const f = dispatchFixture(initial);
      await f.dispatch();
      expect(f.counts()).toEqual({ starts: 1, checks: 1, calls: '' });
      if (initial) expect(readFileSync(f.shared, 'utf8') === initial).toBe(true);
    }
  });
  it.each(['auth.json', 'auth.lock'])('refuses a planted %s link before rotating', async (file) => {
    const f = dispatchFixture(file === 'auth.lock' ? login(-60) : undefined);
    writeFileSync(f.mirrored, login(-60));
    symlinkSync(f.mirrored, f.shared.replace('auth.json', file));
    await expect(f.dispatch()).rejects.toThrow('Codex credential refresh failed');
    expect(f.counts().calls).toBe('');
    expect(f.counts().starts).toBe(0);
  });
  it('does nothing for another CLI', async () => {
    const f = dispatchFixture(login(-60));
    await f.dispatch('gemini');
    expect(f.counts()).toEqual({ starts: 1, checks: 0, calls: '' });
  });
  it.each(['mirror', 'reseed'])(
    'blocks preparation when the MCP %s copy exits 1',
    async (phase) => {
      const f = dispatchFixture(login(600));
      utimesSync(f.shared, 200, 200);
      writeFileSync(
        join(f.root, 'bin/cp'),
        `#!/bin/sh
case "$1" in
  ${phase === 'mirror' ? '-a' : '-p'}) exit 1;;
esac
exec /bin/cp "$@"
`,
        { mode: 0o755 },
      );
      await expect(
        mergeCliMcpIntoTaskVolume(
          't984-failed-' + phase,
          'codex',
          'test-image',
          [{ name: 'fixture', command: 'node', args: [] }],
          f.docker,
        ),
      ).rejects.toThrow(
        phase === 'mirror' ? 'credential mirror failed' : 'credential directory preparation failed',
      );
      expect(f.counts().calls).toBe(phase === 'mirror' ? '' : 'mcp add\n');
    },
  );
  it('mirrors before MCP and reseeds even a failed add in the same locked shell', async () => {
    const f = dispatchFixture(login(600));
    writeFileSync(f.mirrored, login(-60));
    utimesSync(f.mirrored, 100, 100);
    utimesSync(f.shared, 200, 200);
    const diagnostics = { failedNames: [] as readonly string[] };
    const merged = await mergeCliMcpIntoTaskVolume(
      't984-mcp',
      'codex',
      'test-image',
      [{ name: 'fixture', command: 'node', args: [] }],
      f.docker,
      diagnostics,
    );
    expect(merged).toBe(false);
    expect(diagnostics.failedNames).toEqual(['fixture']);
    expect(f.counts().calls).toBe('mcp add\n');
    expect(readFileSync(f.shared, 'utf8') === f.fresh).toBe(true);
  });
});

describe('T984 Codex login admission', () => {
  async function withActive(f: ReturnType<typeof dispatchFixture>, check: () => Promise<void>) {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.hold(async () => {
      started.resolve();
      await finish.promise;
    });
    const first = f.dispatch('codex', 900_000);
    try {
      await Promise.race([started.promise, first]);
      f.hold();
      await check();
    } finally {
      finish.resolve();
      await first;
    }
  }

  it('admits a lone near run, holds its sibling before renewal, then allows the next pickup', async () => {
    const f = dispatchFixture(login(600));
    await withActive(f, async () => {
      await expect(f.dispatch('codex', 500_000)).rejects.toMatchObject({
        name: 'CodexLoginBusyError',
      });
      expect(f.verdicts).toEqual(['skip 600', 'wait 600']);
      f.advance(550_000);
      await expect(f.dispatch()).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
      expect(f.counts()).toMatchObject({ starts: 1, calls: '' });
    });
    await f.dispatch();
    expect(f.counts()).toMatchObject({ starts: 2, calls: 'mcp list\n' });
  });

  it('rechecks the exact overlap boundary at pickup and skips an unsafe wait to refresh', async () => {
    const f = dispatchFixture(login(600));
    const busy = (timeoutMs?: number) => codexLoginBusy('t984', timeoutMs, f.docker);
    await withActive(f, async () => {
      f.advance(360_000);
      expect(await busy()).toBe(false);
      expect(await busy(120_001)).toBe(true);
      await f.dispatch();
      expect(f.counts()).toMatchObject({ starts: 2, calls: '' });
      f.advance(1);
      expect(await busy()).toBe(true);
    });
    expect(await busy()).toBe(false);
  });

  it('uses the incoming timeout, permits other volumes and rechecks after in-run rotation', async () => {
    const f = dispatchFixture(login(600));
    const other = dispatchFixture(login(600), 'rotate', 'another-task');
    await withActive(f, async () => {
      await f.dispatch('codex', 300_000);
      await other.dispatch('codex', 900_000);
      expect(other.counts().starts).toBe(1);
      writeFileSync(f.shared, f.fresh);
      await f.dispatch('codex', 900_000);
      expect(f.counts().starts).toBe(3);
    });
  });

  it('admits exactly one simultaneous near start under the real flock', async () => {
    const f = dispatchFixture(login(600));
    const both = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.hold(async () => {
      if (f.counts().starts === 2) both.resolve();
      await finish.promise;
    });
    const pickups = [f.dispatch('codex', 900_000), f.dispatch('codex', 900_000)];
    await Promise.race([both.promise, ...pickups]).catch(() => {});
    finish.resolve();
    const results = await Promise.allSettled(pickups);
    expect(f.counts().starts).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ name: 'CodexLoginBusyError' }),
      }),
    );
  });

  it('bounds a lost end mirror by the holder budget even when the next run is longer', async () => {
    const f = dispatchFixture(login(600));
    f.dropMirror();
    await f.dispatch('codex', 120_000);
    await expect(f.dispatch('codex', 900_000)).rejects.toMatchObject({
      name: 'CodexLoginBusyError',
    });
    f.advance(181_000);
    await f.dispatch('codex', 900_000);
    expect(f.counts().starts).toBe(2);
  });

  it('stops MCP if it cannot read expiry beside a live run', async () => {
    const f = dispatchFixture(login(600));
    await withActive(f, async () => {
      writeFileSync(join(f.root, 'bin/node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await expect(
        mergeCliMcpIntoTaskVolume(
          't984-mcp-check-failure',
          'codex',
          'test-image',
          [{ name: 'fixture', command: 'node', args: [] }],
          f.docker,
        ),
      ).rejects.toThrow('credential mirror failed');
      expect(f.counts().calls).toBe('');
    });
  });

  it('never spends a due token in MCP preparation beside the active run', async () => {
    const f = dispatchFixture(login(600));
    await withActive(f, async () => {
      f.advance(550_000);
      await expect(
        mergeCliMcpIntoTaskVolume(
          't984-busy',
          'codex',
          'test-image',
          [{ name: 'fixture', command: 'node', args: [] }],
          f.docker,
        ),
      ).rejects.toMatchObject({ name: 'CodexLoginBusyError' });
      expect(f.counts().calls).toBe('');
    });
  });
});
