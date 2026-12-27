import { volumeReaderFiles } from '../../test/support/volume-reader.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { posix } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SANDBOX_GID, SANDBOX_UID } from './sandbox-identity.js';
import {
  geminiMcpPrelude,
  GEMINI_SETTINGS_PREPARE_SCRIPT,
  withGeminiSettingsLock,
  buildGeminiSettingsPrepareScript,
  GEMINI_SETTINGS_READ_LIMIT,
} from './gemini-settings.js';

function prepare({
  rtk = false,
  protect = true,
  selected,
  uid = 0,
  mode = 0o644,
  system = {},
  user = {},
  userStat,
  files = new Map<string, string>(),
  cli,
}: {
  rtk?: boolean;
  protect?: boolean;
  selected?: string;
  uid?: number;
  mode?: number;
  system?: unknown;
  user?: unknown;
  userStat?: { isFile(): boolean; size: number };
  files?: Map<string, string>;
  cli?: string;
} = {}) {
  files.set(selected ?? '/etc/gemini-cli/settings.json', JSON.stringify(system));
  const file = '/home/node/.gemini/settings.json';
  if (!files.has(file)) files.set(file, JSON.stringify(user));
  const cliRoot = '/usr/local/lib/node_modules/@google/gemini-cli';
  if (cli !== undefined)
    files.set(
      `${cliRoot}/package.json`,
      JSON.stringify({ name: '@google/gemini-cli', version: cli }),
    );
  const output = vi.fn();
  const setuid = vi.fn();
  const setgid = vi.fn();
  const fs = {
    ...volumeReaderFiles(files),
    lstatSync: (file: string) => {
      if (!files.has(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (userStat && file === '/home/node/.gemini/settings.json') return userStat;
      return { isFile: () => true, uid, mode, size: files.get(file)!.length };
    },
    readFileSync: (file: string) => files.get(file),
    realpathSync: () => {
      if (cli === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return `${cliRoot}/dist/index.js`;
    },
    writeFileSync: (file: string, value: string) => {
      expect(setuid).toHaveBeenCalledWith(SANDBOX_UID);
      expect(setgid).toHaveBeenCalledWith(SANDBOX_GID);
      files.set(file, value);
    },
    renameSync: (from: string, to: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    rmSync: (file: string) => files.delete(file),
  };
  runInNewContext(GEMINI_SETTINGS_PREPARE_SCRIPT, {
    Buffer,
    require: (name: string) =>
      name === 'node:fs' ? fs : name === 'node:path' ? posix : { randomUUID: () => 'test' },
    process: {
      env: {
        HOME: '/home/node',
        PATH: '/usr/local/bin',
        HAIVE_GEMINI_RTK: String(rtk),
        HAIVE_GEMINI_PROTECT: String(protect),
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: selected,
      },
      setgid,
      setuid,
      stdout: { write: output },
      exit: (code: number) => {
        throw Error('helper exit ' + code);
      },
    },
  });
  const { haiveGeminiCliVersion: version, ...written } = JSON.parse(output.mock.calls[0]![0]);
  return {
    system: written,
    version,
    user: JSON.parse(files.get('/home/node/.gemini/settings.json')!),
  };
}
it.each([
  ['0.73.0', '0.73.0'],
  ['latest', null],
  [undefined, null],
])('reports the installed gemini-cli version %s', (cli, version) => {
  expect(prepare({ cli }).version).toBe(version);
});
it('merges Haive image policy and every unrelated system key, overriding only ignoreLocalEnv', () => {
  const system = {
    experimental: { enableAgents: false },
    skills: { disabled: ['skill-creator'] },
    general: { enableAutoUpdate: false },
    advanced: { ignoreLocalEnv: false, other: 2 },
  };
  expect(prepare({ system }).system).toEqual({
    ...system,
    advanced: { other: 2, ignoreLocalEnv: true },
  });
});
it('preserves the image dotenv policy when only preparing MCP settings', () => {
  const system = { advanced: { ignoreLocalEnv: false } };
  expect(prepare({ system, protect: false }).system).toEqual(system);
});
it('reads the selected system settings path', () => {
  expect(
    prepare({ selected: '/custom/system.json', system: { selected: true } }).system.selected,
  ).toBe(true);
});
it.each([{ uid: 1000 }, { mode: 0o666 }, { system: [] }, { system: { advanced: false } }])(
  'refuses invalid system input %j',
  (input) => {
    expect(() => prepare(input)).toThrow();
  },
);
it('carries only the generated RTK hook, preserves auth, MCP and existing hooks, and is idempotent', () => {
  const user = {
    security: { auth: { selectedType: 'gemini-api-key' } },
    mcpServers: { trusted: { command: 'server' } },
    theme: 'Dark',
    hooks: { BeforeTool: [{ matcher: 'read_file', hooks: [{ command: 'user-hook' }] }] },
  };
  const result = prepare({ rtk: true, user });
  expect(result.user.security).toEqual(user.security);
  expect(result.user.mcpServers).toEqual(user.mcpServers);
  expect(result.user.theme).toBe(user.theme);
  expect(result.user.hooks.BeforeTool[0]).toEqual(user.hooks.BeforeTool[0]);
  expect(result.user.hooks.BeforeTool).toHaveLength(2);
  expect(result.user.hooks.BeforeTool[1]).toEqual({
    matcher: 'run_shell_command',
    hooks: [{ type: 'command', command: 'rtk hook gemini' }],
  });
  expect(prepare({ rtk: true, user: result.user }).user).toEqual(result.user);
  expect(prepare({ user }).user).toEqual(user);
});

it('T994.43 prepares the RTK hook in commented user settings without losing auth', () => {
  const user = { selectedAuthType: 'oauth-personal', url: 'https://example.invalid/"/*keep*/' };
  const files = new Map([
    ['/home/node/.gemini/settings.json', '// user\n' + JSON.stringify(user) + ' /* end */'],
  ]);
  const result = prepare({ rtk: true, files });
  expect(result.user).toMatchObject(user);
  expect(result.user.hooks.BeforeTool[0].hooks[0].command).toBe('rtk hook gemini');
});

it.each([
  { regular: true, size: GEMINI_SETTINGS_READ_LIMIT + 1, code: 66 },
  { regular: false, size: 0, code: 67 },
])(
  'T994.55 refuses unsafe user settings with exit $code before parsing',
  ({ regular, size, code }) => {
    const userStat = { isFile: () => regular, size };
    const files = new Map([['/home/node/.gemini/settings.json', '{']]);
    expect(() => prepare({ rtk: true, userStat, files })).toThrow('helper exit ' + code);
    expect(files.get('/home/node/.gemini/settings.json')).toBe('{');
  },
);

it('T994.47 refuses malformed RTK input without changing the user settings', () => {
  const file = '/home/node/.gemini/settings.json';
  const raw = '{"selectedAuthType":"oauth-personal"} /* unclosed';
  const files = new Map([[file, raw]]);
  expect(() => prepare({ rtk: true, files })).toThrow('helper exit 65');
  expect(files.get(file)).toBe(raw);
});

it('serializes user-setting writers for the same volume and releases after a failure', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const first = withGeminiSettingsLock('same-volume', async () => {
    order.push('first');
    await held;
    throw new Error('failed');
  }).catch(() => undefined);
  const second = withGeminiSettingsLock('same-volume', async () => {
    order.push('second');
  });
  await withGeminiSettingsLock('other-volume', async () => {
    order.push('other');
  });
  expect(order).toEqual(['first', 'other']);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'other', 'second']);
});

it('bounds settings reads before parsing with an injectable limit', () => {
  expect(GEMINI_SETTINGS_READ_LIMIT).toBe(1_048_576);
  expect(() =>
    runInNewContext(buildGeminiSettingsPrepareScript(4), {
      require: (name: string) =>
        name === 'node:fs'
          ? { lstatSync: () => ({ isFile: () => true, uid: 0, mode: 0o644, size: 5 }) }
          : posix,
      process: { env: {} },
    }),
  ).toThrow('Invalid settings file');
});

it('T994.37 clears a commented Gemini summary copy and still refuses malformed settings', () => {
  const home = mkdtempSync(posix.join(tmpdir(), 'gemini-summary-'));
  const file = posix.join(home, 'settings.json');
  const run = () => spawnSync('sh', ['-c', geminiMcpPrelude(home)], { encoding: 'utf8' });
  try {
    const value = 'https://example.invalid/"/*keep*/';
    writeFileSync(
      file,
      '{ // user\n "url": ' + JSON.stringify(value) + ', /* local */ "mcpServers": {"own":{}} }',
    );
    expect(run().status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ url: value, mcpServers: {} });
    for (const invalid of ['{"mcpServers":', '{} /* unclosed']) {
      writeFileSync(file, invalid);
      const refused = run();
      expect(refused.status).toBe(98);
      expect(refused.stderr).toMatch(/malformed.*settings\.json/i);
      expect(readFileSync(file, 'utf8')).toBe(invalid);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
