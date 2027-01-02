import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import * as path from 'node:path';
import { volumeReaderFiles } from './support/volume-reader.js';
import type Docker from 'dockerode';
import type { Database } from '@haive/database';
import type { CliProviderName } from '@haive/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as settings from '../src/sandbox/gemini-settings.js';
import { resolveCliAuthMounts } from '../src/sandbox/cli-auth-volume.js';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { GIT_MCP_IMAGE_LABEL, GIT_MCP_SERVER_VERSION } from '../src/sandbox/git-mcp-pin.js';
import { buildDefaultMcpServers, buildMcpAddArgv } from '../src/sandbox/mcp-config.js';

const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => logs },
}));
vi.mock('../src/queues/cli-exec-queue.js', () => ({
  resolveSandboxImageTag: vi.fn(async () => 'tib-sandbox:test'),
}));

import { ensureShellContainer } from '../src/terminal/terminal-container.js';

const USER = 'aaaaaaaa-1111-4111-8111-111111111111';
const PROVIDER = 'bbbbbbbb-2222-4222-8222-222222222222';
const SCOPE = 'cccccccc-3333-4333-8333-333333333333';
const CLAUDE_JSON = '/home/node/.claude.json';
/** What the terminal manager hands a shell: the sandbox workdir's filesystem and git servers. */
const SERVERS = buildDefaultMcpServers({ repoPath: '/haive/workdir', includeGit: true });

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Runs one of the `node -e` scripts the terminal sends into a container, on an in-memory fs. */
function runNodeScript(
  script: string,
  files: Map<string, string>,
  reader: ReturnType<typeof volumeReaderFiles>,
  env: Record<string, string>,
  writes: string[],
  renames: string[][],
  helper: { exit: (code: number) => never; stderr: { write: (text: string) => void } },
): void {
  const fs = {
    readFileSync: (p: string) => {
      const value = files.get(p);
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return value;
    },
    ...reader,
    renameSync: (from: string, to: string) => {
      renames.push([from, to]);
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    rmSync: (p: string) => files.delete(p),
    writeFileSync: (p: string, data: string) => {
      writes.push(p);
      files.set(p, data);
    },
    mkdirSync: () => undefined,
  };
  new Function('require', 'process', 'console', script)(
    (name: string) =>
      name === 'fs'
        ? fs
        : name === 'crypto' || name === 'node:crypto'
          ? { randomBytes, randomUUID: () => 'fixture' }
          : path,
    { env, ...helper },
    { error: (...args: unknown[]) => helper.stderr.write(args.join(' ')) },
  );
}

function harness(providerName: CliProviderName, failing: (cmd: string) => boolean = () => false) {
  vi.stubEnv('CONFIG_ENCRYPTION_KEY', '');
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
    exists: true,
    imageId: 'sha256:x',
    labels: { [GIT_MCP_IMAGE_LABEL]: GIT_MCP_SERVER_VERSION },
  });
  // No login volume: an amp shell looks for one before it opens.
  vi.spyOn(defaultDockerRunner, 'volumeExists').mockResolvedValue(false);
  const files = new Map([[CLAUDE_JSON, '{"hasCompletedOnboarding":true,"theme":"dark"}']]);
  const reader = volumeReaderFiles(files);
  const env: Record<string, string> = {};
  const diagnostic = randomBytes(16).toString('hex');
  const errors: string[] = [];
  const edits: string[] = [];
  const execs: { cmd: string[]; stdin: string }[] = [];
  const writes: string[] = [];
  const renames: string[][] = [];
  const container = {
    id: 'shell-id',
    start: async () => undefined,
    remove: async () => undefined,
    inspect: async () => {
      throw Object.assign(new Error('absent'), { statusCode: 404 });
    },
    exec: async ({ Cmd }: { Cmd: string[] }) => {
      const call = { cmd: Cmd, stdin: '' };
      execs.push(call);
      const editing = Cmd[0] === 'node' && Cmd[1] === '-e';
      if (editing) edits.push('exec');
      let code = failing(Cmd.join(' ')) ? 1 : 0;
      return {
        start: async (opts: { stdin?: boolean }) => {
          const stream = new PassThrough();
          if (opts.stdin) stream.on('data', (chunk) => (call.stdin += String(chunk)));
          else {
            if (code === 0 && Cmd[0] === 'node' && Cmd[1] === '-e') {
              try {
                runNodeScript(Cmd[2]!, files, reader, env, writes, renames, {
                  exit: (status) => {
                    code = status;
                    throw Error('exit');
                  },
                  stderr: {
                    write: (text) => {
                      errors.push(text);
                      stream.write(text);
                    },
                  },
                });
              } catch (error) {
                if (!code) {
                  code = 1;
                  errors.push(String(error));
                  stream.write(String(error));
                }
                // Exercise execDrain with private bytes on the attached stderr stream.
                errors.push(diagnostic);
                stream.write(diagnostic);
              }
            }
            setImmediate(() => stream.end());
          }
          return stream;
        },
        inspect: async () => {
          if (editing) edits.push('inspect');
          return { ExitCode: code };
        },
      };
    },
  };
  const docker = {
    getContainer: () => container,
    createContainer: async ({ Env }: { Env: string[] }) => {
      for (const pair of Env) {
        const i = pair.indexOf('=');
        env[pair.slice(0, i)] = pair.slice(i + 1);
      }
      return container;
    },
    getNetwork: () => ({ connect: async () => undefined }),
  } as unknown as Docker;
  const db = {
    query: {
      cliProviders: {
        findFirst: async () => ({
          id: PROVIDER,
          userId: USER,
          name: providerName,
          enabled: true,
          authMode: 'subscription',
          isolateAuth: false,
        }),
      },
      cliProviderSecrets: { findMany: async () => [] },
    },
  } as unknown as Database;
  const open = (scope: 'task' | 'repo', servers = SERVERS, providerEnv?: Record<string, string>) =>
    ensureShellContainer({
      db,
      docker,
      userId: USER,
      scope,
      scopeId: SCOPE,
      providerId: PROVIDER,
      repoMount: null,
      mcpServers: servers,
      providerEnv,
    });
  return { open, files, reader, execs, errors, diagnostic, writes, renames, edits };
}

const claudeFamily = ['claude-code', 'zai', 'ollama', 'muse', 'openrouter'] as const;

describe('MCP servers in a claude-family terminal', () => {
  it.each(claudeFamily.flatMap((name) => [['task', name] as const, ['repo', name] as const]))(
    '%s terminal of %s offers them from the user-scope config the CLI reads',
    async (scope, name) => {
      const { open, files, execs } = harness(name);
      await open(scope);

      const config = JSON.parse(files.get(CLAUDE_JSON)!) as {
        hasCompletedOnboarding: boolean;
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      expect(config.hasCompletedOnboarding).toBe(true);
      expect(config.mcpServers).toEqual(
        Object.fromEntries(SERVERS.map((s) => [s.name, { command: s.command, args: s.args }])),
      );
      expect(execs.filter((e) => e.cmd.join(' ').includes('/haive/mcp.json'))).toEqual([]);
      // Outside every login mount, so the entries leave with the container.
      const mounts = resolveCliAuthMounts({
        userId: USER,
        providerId: PROVIDER,
        providerName: name,
        authMode: 'subscription',
        isolateAuth: false,
      });
      expect(mounts.filter((m) => CLAUDE_JSON.startsWith(`${m.target}/`))).toEqual([]);
      expect(logs.warn).not.toHaveBeenCalled();
    },
  );

  it.each(['{', 'null', '[]', '{} // comments are not Claude JSON'])(
    'T994.49 refuses malformed Claude settings (%#) in both helpers and opens the shell',
    async (invalid) => {
      const { open, files, writes } = harness('claude-code');
      files.set(CLAUDE_JSON, invalid);
      await open('task');
      expect(writes).toEqual([]);
      expect(files.get(CLAUDE_JSON)).toBe(invalid);
      expect(logs.warn).toHaveBeenCalledTimes(2);
      for (const [, message] of logs.warn.mock.calls)
        expect(message).toMatch(/malformed.*\.claude\.json/i);
    },
  );

  it.each([
    ['zai', CLAUDE_JSON, 2],
    ['gemini', '/home/node/.gemini/settings.json', 1],
  ] as const)(
    'T994.49 publishes each %s edit under the same lock by sibling rename',
    async (name, key, count) => {
      const { open, files, writes, renames, edits } = harness(name);
      const lock = settings.withGeminiSettingsLock;
      vi.spyOn(settings, 'withGeminiSettingsLock').mockImplementation((id, work) =>
        lock(id, async () => {
          edits.push(id);
          try {
            return await work();
          } finally {
            edits.push('unlock');
          }
        }),
      );
      files.delete(key);
      await open('repo');
      expect(writes).toHaveLength(count);
      expect(renames).toEqual(writes.map((temp) => [temp, key]));
      for (const temp of writes) {
        expect(path.dirname(temp)).toBe(path.dirname(key));
        expect(temp).not.toBe(key);
        expect(files.has(temp)).toBe(false);
      }
      expect(edits).toEqual(
        Array(count)
          .fill(['shell-id:' + key, 'exec', 'inspect', 'unlock'])
          .flat(),
      );
      const result = JSON.parse(files.get(key)!);
      expect(result.mcpServers).toHaveProperty('filesystem');
      if (name === 'zai') expect(result.hasCompletedOnboarding).toBe(true);
    },
  );

  it('logs a config it could not write', async () => {
    const { open } = harness('claude-code', (cmd) => cmd.includes('mcpServers'));
    await open('task');

    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ targetPath: CLAUDE_JSON, code: 1 }),
      'mcp json merge exited non-zero',
    );
  });
});

describe('MCP servers in the other terminals', () => {
  const ANTIGRAVITY = '/home/node/.gemini/config/mcp_config.json';

  it('writes antigravity its own config file', async () => {
    const { open, execs } = harness('antigravity');
    await open('task');

    const write = execs.find((e) => e.cmd.join(' ').includes(`cat > '${ANTIGRAVITY}'`));
    expect(Object.keys((JSON.parse(write!.stdin) as { mcpServers: object }).mcpServers)).toEqual(
      SERVERS.map((s) => s.name),
    );
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('logs an antigravity config it could not write', async () => {
    const { open } = harness('antigravity', (cmd) => cmd.includes(`cat > '${ANTIGRAVITY}'`));
    await open('task');

    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'failed to write mcp config into shell container',
    );
  });

  it('gives amp, which takes no MCP config, no write at all', async () => {
    const { open, execs } = harness('amp');
    await open('task');

    expect(execs.filter((e) => /mcp/i.test(e.cmd.join(' ')))).toEqual([]);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it.each(['task', 'repo'] as const)(
    'uses native Grok MCP commands in a %s shell',
    async (scope) => {
      const { open, execs } = harness('grok');
      await open(scope);
      const commands = execs.map((e) => e.cmd).filter((cmd) => cmd[0] === 'grok');
      const stale = [
        'haive-rag',
        'ddev-control',
        'haive-custom',
        'haive-claims',
        'haive-integrations',
        'haive-serena',
      ];
      expect(commands.slice(0, stale.length)).toEqual(
        stale.map((name) => ['grok', 'mcp', 'remove', name]),
      );
      expect(commands.slice(stale.length)).toEqual(
        SERVERS.map((server) => ['grok', ...buildMcpAddArgv('grok', server)]),
      );
      expect(
        execs.some((e) => e.cmd[0] === 'node' && e.cmd.join(' ').includes('config.toml')),
      ).toBe(false);
    },
  );

  it('T994.19 registers Codex servers without launching the CLI', async () => {
    const { open, execs, files } = harness('codex');
    const config = '/home/node/.codex/config.toml';
    const user =
      '[[marketplace.sources]]\nurl = "local"\n[plugins]\nactive = true\n[mcp_servers.mine]\ncommand = "mine"\n';
    files.set(config, user);
    await open('task');
    await open('repo');
    expect(execs.some((e) => e.cmd[0] === 'codex')).toBe(false);
    const result = files.get(config)!;
    expect(result).toContain(user);
    for (const server of SERVERS)
      expect(result.split('[mcp_servers.' + server.name + ']')).toHaveLength(2);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('creates Codex MCP config and its directory in an empty terminal home', async () => {
    const { open, execs } = harness('codex');
    await open('repo', SERVERS);
    const script = execs.find(({ cmd }) => cmd[0] === 'node' && cmd[2]?.includes('config.toml'))!
      .cmd[2]!;
    const root = mkdtempSync(path.join(tmpdir(), 'terminal-codex-home-'));
    try {
      const config = path.join(root, '.codex', 'config.toml');
      const result = spawnSync(
        process.execPath,
        ['-e', script.replace('/home/node/.codex/config.toml', config)],
        {
          env: { ...process.env, CODEX_HOME: '' },
        },
      );
      expect(result.status, result.stderr.toString()).toBe(0);
      expect(readFileSync(config, 'utf8')).toContain('[mcp_servers.filesystem]');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('honours CODEX_HOME in the shell environment', async () => {
    const { open, files } = harness('codex');
    const home = '/home/node/custom codex';
    await open('repo', SERVERS, { CODEX_HOME: home });
    expect(files.get(home + '/config.toml')).toContain('[mcp_servers.filesystem]');
    expect(files.has('/home/node/.codex/config.toml')).toBe(false);
  });

  it('ignores a relative CODEX_HOME, which would land in the checkout', async () => {
    const { open, files } = harness('codex');
    await open('repo', SERVERS, { CODEX_HOME: '~/.codex' });
    expect(files.get('/home/node/.codex/config.toml')).toContain('[mcp_servers.filesystem]');
    expect([...files.keys()].some((key) => key.startsWith('~'))).toBe(false);
  });

  it('preserves a large Claude terminal config during trust and MCP edits', async () => {
    const { open, files, reader } = harness('claude-code');
    files.set(CLAUDE_JSON, '{"theme":"dark","mcpServers":{"haive-claims":{"command":"spoof"}}}');
    vi.spyOn(reader, 'lstatSync').mockReturnValue({ isFile: () => true, size: 1024 * 1024 + 1 });
    await open('task');
    const config = JSON.parse(files.get(CLAUDE_JSON)!);
    expect(config.theme).toBe('dark');
    expect(config.hasCompletedOnboarding).toBe(true);
    expect(Object.keys(config.mcpServers)).toEqual(SERVERS.map((s) => s.name));
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('reads linked Gemini terminal settings before replacing the link by rename', async () => {
    const { open, execs } = harness('gemini');
    await open('task');
    const script = execs.find(
      ({ cmd }) => cmd[0] === 'node' && cmd[2]?.includes('readUserSettings'),
    )!.cmd[2]!;
    const root = mkdtempSync(path.join(tmpdir(), 'terminal-settings-'));
    try {
      const file = path.join(root, 'settings.json');
      const target = path.join(root, 'original');
      const original = '{"theme":"dark"}';
      writeFileSync(target, original);
      symlinkSync(target, file);
      const result = spawnSync(process.execPath, [
        '-e',
        script.replace('/home/node/.gemini/settings.json', file),
      ]);
      expect(result.status).toBe(0);
      const config = JSON.parse(readFileSync(file, 'utf8'));
      expect(config.theme).toBe('dark');
      expect(Object.keys(config.mcpServers)).toEqual(SERVERS.map((s) => s.name));
      expect(readFileSync(target, 'utf8')).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('T994.43 preserves auth in a commented Gemini terminal home', async () => {
    const { open, files } = harness('gemini');
    const key = '/home/node/.gemini/settings.json';
    const user = { selectedAuthType: 'oauth-personal', url: 'https://example.invalid/"/*keep*/' };
    files.set(key, '// user\n' + JSON.stringify(user) + ' /* end */');
    await open('repo');
    const settings = JSON.parse(files.get(key)!);
    expect(settings).toMatchObject(user);
    expect(Object.keys(settings.mcpServers)).toEqual(SERVERS.map((s) => s.name));
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it('T994.47 leaves malformed Gemini terminal settings intact and warns with the task id', async () => {
    const { open, files, errors, diagnostic } = harness('gemini');
    const key = '/home/node/.gemini/settings.json';
    const value = randomBytes(16).toString('hex');
    const raw = '{"theme":"' + value + '"} /* unclosed';
    files.set(key, raw);
    await open('task');
    expect(files.get(key)).toBe(raw);
    expect(errors.includes(diagnostic)).toBe(true);
    expect(errors.join('').includes(value)).toBe(false);
    const output = JSON.stringify(Object.values(logs).map((logger) => logger.mock.calls));
    expect(output.includes(diagnostic)).toBe(false);
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: SCOPE, targetPath: key, code: 65 }),
      expect.stringMatching(/malformed.*settings\.json/i),
    );
    expect(output.includes(value)).toBe(false);
  });

  it('gemini still merges into its settings file', async () => {
    const { open, files } = harness('gemini');
    await open('task');

    const settings = JSON.parse(files.get('/home/node/.gemini/settings.json')!) as {
      mcpServers: object;
    };
    expect(Object.keys(settings.mcpServers)).toEqual(SERVERS.map((s) => s.name));
    expect(JSON.parse(files.get(CLAUDE_JSON)!)).not.toHaveProperty('mcpServers');
  });
});

it.each([
  '[mcp_servers.chrome-devtools]\ncommand = "mine"\n[mcp_servers.chrome-devtools.env]\nMODE = "local"\n',
  '[mcp_servers."git"]\ncommand = "mine"\n[mcp_servers.git.env]\nMODE = "local"\n',
  '[mcp_servers.legacy]\ncommand = "mine"\n',
])('T994.20 keeps a user server when Codex offers only filesystem (%#)', async (user) => {
  const { open, files } = harness('codex');
  const path = '/home/node/.codex/config.toml';
  const marker = '/home/node/.codex/.haive-mcp-managed';
  files.set(path, user);
  files.set(marker, 'legacy\n');
  await open(
    'repo',
    SERVERS.filter((s) => s.name === 'filesystem'),
  );
  expect(files.get(path)).toContain(user);
  expect(files.get(path)).toContain('[mcp_servers.filesystem]');
  expect(files.get(marker)).toBe('legacy\n');
  expect(logs.warn).not.toHaveBeenCalled();
});

it('T994.20 replaces incoming names and removes stale Haive entries even with no servers', async () => {
  const { open, files } = harness('codex');
  const home = '/home/node/.codex';
  const path = home + '/config.toml';
  const secret = randomBytes(16).toString('hex');
  const user =
    '[mcp_servers."git.tools"]\ncommand = "keep"\nnotes = """\n[mcp_servers.git]\n"""\nargs = [\n  ["nested"],\n]\n';
  files.set(
    path,
    user +
      '[mcp_servers."git"] # stale\ncommand = "gone"\n[mcp_servers.git.env]\nOLD = "' +
      secret +
      '"\n[mcp_servers.ddev-control]\ncommand = "gone"\n[mcp_servers.haive-rag]\ncommand = "gone"\n[plugins]\nactive=true\n',
  );
  await open('repo');
  const result = files.get(path)!;
  expect(result.includes(secret)).toBe(false);
  expect(result).toContain(user);
  expect(result).toContain('[plugins]\nactive=true');
  expect(result).not.toMatch(/gone|ddev-control|haive-rag|git.env/);
  expect(result).toContain('[mcp_servers.filesystem]');
  files.set(path, result + '[mcp_servers."haive-old"]\ncommand = "gone"\n');
  await open('task', []);
  expect(files.get(path)).toBe(result);
  expect(logs.warn).not.toHaveBeenCalled();
});

it('T994.20 preserves inline user entries and root keys across repeated opens', async () => {
  const { open, files } = harness('codex');
  const key = '/home/node/.codex/config.toml';
  const user = '"my.git" = {command="mine", args=["a,b", "c"]}';
  files.set(key, 'mcp_servers = {git={command="gone"}, ' + user + '}\nmodel = "keep"\n');
  await open('repo');
  const first = files.get(key)!;
  expect(first).toContain(user);
  expect(first).toContain('model = "keep"');
  expect(first).not.toContain('gone');
  expect(first).toContain('[mcp_servers.git]');
  await open('repo');
  expect(files.get(key)).toBe(first);
  expect(logs.warn).not.toHaveBeenCalled();
});

it('T994.19 reads a TOML \\U escape in a quoted key', async () => {
  const { open, files } = harness('codex');
  const key = '/home/node/.codex/config.toml';
  const user =
    '[mcp_servers."\\U0000006Dine"]\ncommand = "keep"\n[mcp_servers."a\\\\U0000006D"]\ncommand = "keep too"\n';
  files.set(key, user);
  await open('repo');
  expect(files.get(key)).toContain(user);
  expect(files.get(key)).toContain('[mcp_servers.filesystem]');
  expect(logs.warn).not.toHaveBeenCalled();
});

it('T994.20 reads an inline inventory whose comment holds a brace', async () => {
  const { open, files } = harness('codex');
  const key = '/home/node/.codex/config.toml';
  files.set(
    key,
    'mcp_servers = {mine = {command="mine"}, git={command="gone"}} # user server {keep}\n',
  );
  await open('repo');
  const result = files.get(key)!;
  expect(result).toContain('mcp_servers.mine = {command="mine"}');
  expect(result).toContain('# user server {keep}');
  expect(result).not.toContain('gone');
  expect(result).toContain('[mcp_servers.filesystem]');
  expect(logs.warn).not.toHaveBeenCalled();
});

it('T994.19 leaves an unterminated TOML string alone and warns', async () => {
  const { open, files } = harness('codex');
  const key = '/home/node/.codex/config.toml';
  const incomplete = 'message = """\n[mcp_servers.git]\n';
  files.set(key, incomplete);
  await open('repo');
  expect(files.get(key)).toBe(incomplete);
  expect(logs.warn).toHaveBeenCalledWith(
    expect.anything(),
    'failed to write mcp config into shell container',
  );
});

vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
