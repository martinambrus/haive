import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mergeCliMcpIntoTaskVolume,
  resolveTaskAuthMounts,
  usesPrivateAuthCopy,
} from '../src/sandbox/task-auth-volume.js';
import { expandPrivateCopies } from '../src/sandbox/sandbox-runner.js';
import {
  codexCredentialScript,
  mirrorCodexCredentials,
  ensureCodexCredentials,
} from '../src/sandbox/codex-credentials.js';
import type { DockerRunner } from '../src/sandbox/docker-runner.js';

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
    const command = run.mock.calls[1]![0].cmd[2] as string;
    expect(command).toContain("'mcp' 'add'");
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2]![0].cmd[2]).toContain('.auth-seed-XXXXXX');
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

it('MCP reseed failures prevent preparation even after a failed add', async () => {
  const run = vi
    .fn()
    .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false })
    .mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'add failed',
      durationMs: 0,
      timedOut: false,
    })
    .mockResolvedValueOnce({
      exitCode: 91,
      stdout: '',
      stderr: 'seed failed',
      durationMs: 0,
      timedOut: false,
    });
  await expect(
    mergeCliMcpIntoTaskVolume('failed-order-fixture', 'codex', 'test-image', [], {
      volumeExists: async () => true,
      run,
    } as unknown as DockerRunner),
  ).rejects.toThrow('credential directory preparation failed');
  expect(run.mock.calls[1]![0].cmd[2]).toContain('mcp remove');
  expect(run.mock.calls[2]![0].cmd[2]).toContain('.auth-seed-XXXXXX');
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

it('E1 mirror carries a newer shared token before the MCP helper reads root', async () => {
  const root = fixture();
  mkdirSync(join(root, '.haive-cred'));
  writeFileSync(join(root, 'auth.json'), 'old');
  utimesSync(join(root, 'auth.json'), 100, 100);
  writeFileSync(join(root, '.haive-cred/auth.json'), 'new');
  utimesSync(join(root, '.haive-cred/auth.json'), 200, 200);
  const run = vi.fn(async (opts) => {
    if (opts.cmd[2].includes('mcp remove')) {
      expect(readFileSync(join(root, 'auth.json'), 'utf8')).toBe('new');
    } else {
      expect(
        script(opts.cmd[2].includes('tmp=$(mktemp "$root/.auth-seed-') ? 'ensure' : 'mirror', root)
          .status,
      ).toBe(0);
    }
    return { exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
  });
  await mergeCliMcpIntoTaskVolume('E1-newer', 'codex', 'test-image', [], {
    volumeExists: async () => true,
    run,
  } as unknown as DockerRunner);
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
  run
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, exitCode: 91 });
  await expect(
    mergeCliMcpIntoTaskVolume('n6-reseed', 'codex', 'test-image', [], runner),
  ).rejects.toThrow('credential directory preparation failed');
  const before = run.mock.calls.length;
  await mergeCliMcpIntoTaskVolume('n6-reseed', 'codex', 'test-image', servers, runner);
  expect(run.mock.calls.length).toBe(before + 3);
  expect(run.mock.calls[before + 1]![0].cmd[2]).toContain("'mcp' 'add'");
});
