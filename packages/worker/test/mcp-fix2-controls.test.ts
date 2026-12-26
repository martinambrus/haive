import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GIT_MCP_PYTHON } from '../src/sandbox/git-mcp-pin.js';
import { codexMcpInventory, codexMcpPrelude } from '../src/sandbox/codex-mcp.js';
import {
  mergeGeminiMcpIntoSettings,
  mergeCliMcpIntoTaskVolume,
  clearTaskAuthPreparationState,
} from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture(inventory = codexMcpInventory([]).content) {
  const root = mkdtempSync(join(tmpdir(), 'fix2-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'inventory.json'), inventory);
  writeFileSync(join(root, 'calls'), '');
  const run = (admitted = true, env: Record<string, string> = {}) =>
    spawnSync(
      'sh',
      [
        '-c',
        codexMcpPrelude(root, admitted).replaceAll(
          '/haive/codex-mcp.json',
          join(root, 'inventory.json'),
        ),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, ...env, PATH: join(root, 'bin') + ':' + process.env.PATH },
      },
    );
  return { root, run };
}
it('D5 Codex preserves a user server and removes inherited terminal git', () => {
  const { root, run } = fixture();
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
 echo "$2 $3" >> '${root}/calls'
 if [ "$2" = list ]; then echo '[{"name":"git"},{"name":"user-own"},{"name":"postgres"}]'; fi
 `,
    { mode: 0o755 },
  );
  expect(run().status).toBe(0);
  const calls = readFileSync(join(root, 'calls'), 'utf8');
  expect(calls).toContain('remove git');
  expect(calls).not.toContain('remove user-own');
  expect(calls).not.toContain('remove postgres');
});
it('D5 Gemini preserves user-own and removes terminal git and marker names', async () => {
  let script = '';
  const task = 'fix2-gemini';
  clearTaskAuthPreparationState(task);
  const runner = {
    volumeExists: async () => true,
    run: async (opts: DockerRunOpts) => {
      script = opts.cmd[2]!;
      return { exitCode: 0 };
    },
  } as unknown as DockerRunner;
  await mergeGeminiMcpIntoSettings(task, {}, runner, { clear: true });
  const program = script.split("node -e '")[1]!.split("\n'")[0]!;
  let settings = {
    theme: 'dark',
    mcpServers: { git: {}, 'user-own': {}, postgres: {}, 'prior-repo': {} },
  };
  const fs = {
    existsSync: () => true,
    readFileSync: (p: string) =>
      p.endsWith('settings.json') ? JSON.stringify(settings) : 'prior-repo\n',
    writeFileSync: (p: string, v: string) => {
      if (p.endsWith('settings.json')) settings = JSON.parse(v);
    },
  };
  new Function('require', program)(() => fs);
  expect(settings).toEqual({ theme: 'dark', mcpServers: { 'user-own': {}, postgres: {} } });
});
it('D2 D3 Grok uses native remove and never a truncating Python rewrite', () => {
  const source = readFileSync(
    new URL('../src/sandbox/task-auth-volume.ts', import.meta.url),
    'utf8',
  );
  expect(source).not.toContain('const clearConfig =');
  expect(source).not.toContain("with open(p, 'w')");
});
it('D1 unadmitted Codex writes nonempty escaped TOML without list/add or Python', () => {
  const { root, run } = fixture(
    codexMcpInventory([
      {
        name: 'quoted.name',
        command: 'node',
        args: ['a"b', 'line\nnext'],
        env: { TOKEN: 'synthetic-secret' },
      },
    ]).content,
  );
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh\necho "$2" >> '${root}/calls'\n[ "$2" = remove ]\n`,
    { mode: 0o755 },
  );
  const result = run(false);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(root, 'calls'), 'utf8')).not.toMatch(/list|add/);
  const config = readFileSync(join(root, 'config.toml'), 'utf8');
  expect(config).toContain('[mcp_servers."quoted.name"]');
  expect(config).toContain('synthetic-secret');
  expect(config).toContain('a\\"b');
  expect(config).toContain('line\\nnext');
});
it.each(['cli', 'catch'])(
  'D7 redacts secrets but preserves HOME PWD and flags in %s diagnostics',
  (mode) => {
    const { root, run } = fixture();
    writeFileSync(
      join(root, 'bin/codex'),
      mode === 'cli'
        ? '#!/bin/sh\necho "HOME=$HOME PWD=$PWD flag=1 OPENAI_API_KEY=$OPENAI_API_KEY" >&2\nexit 7\n'
        : '#!/bin/sh\necho "$OPENAI_API_KEY"\n',
      { mode: 0o755 },
    );
    const result = run(true, { HOME: root, OPENAI_API_KEY: 'S3CR', FLAG: '1' });
    expect(result.status).toBe(98);
    expect(result.stderr).not.toContain('S3CR');
    if (mode === 'cli') {
      expect(result.stderr).toContain(root);
      expect(result.stderr).toContain('flag=1');
    }
  },
);
it('D8 removes unused preparation forwarding and one-element cases', () => {
  const source = readFileSync(
    new URL('../src/sandbox/task-auth-volume.ts', import.meta.url),
    'utf8',
  );
  expect(
    source.slice(
      source.indexOf('async function applyAuthPreparationOnce'),
      source.indexOf('/** Forget applied-preparation'),
    ),
  ).not.toContain('deferIfBusy');
  expect(readFileSync(new URL('./codex-login.test.ts', import.meta.url), 'utf8')).not.toContain(
    "it.each(['refresh'])",
  );
});
it('D9 updates the obsolete Codex root preparation comment', () => {
  const source = readFileSync(
    new URL('../src/sandbox/task-auth-volume.ts', import.meta.url),
    'utf8',
  );
  expect(source).not.toContain('A failed Codex credential carry must stop it.');
});
it('D10 does not substitute a versioned Python literal', () => {
  expect(
    readFileSync(new URL('./codex-mcp-isolation.test.ts', import.meta.url), 'utf8'),
  ).not.toContain('/opt/haive-git-mcp-2026.11.11/');
});
it('D5 Grok preserves user TOML bytes and removes terminal git and marker names', async () => {
  const { root } = fixture();
  const home = join(root, 'home');
  mkdirSync(join(home, '.grok'), { recursive: true });
  const config = join(home, '.grok/config.toml');
  const own =
    '# user comment\n[plugins]\nactive=true\n[mcp_servers.postgres]\ncommand="pg"\n[mcp_servers.user-own]\ncommand="own"\n';
  writeFileSync(
    config,
    own + '[mcp_servers.git]\ncommand="git"\n[mcp_servers.prior-repo]\ncommand="prior"\n',
  );
  writeFileSync(join(home, '.grok/.haive-mcp-managed'), 'prior-repo\n');
  for (const [name, body] of [
    ['chown', 'exit 0'],
    ['runuser', 'shift 3\nexec "$@"'],
  ])
    writeFileSync(join(root, 'bin', name!), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  writeFileSync(
    join(root, 'bin/grok'),
    `#!/usr/bin/env node
 const fs=require('node:fs');
 const args=process.argv.slice(2);
 const file=process.env.HOME+'/.grok/config.toml';
 fs.appendFileSync(${JSON.stringify(join(root, 'calls'))},args.join(' ')+'\\n');
 if(args[1]==='remove') {
  const sections=fs.readFileSync(file,'utf8').split(/(?=^\\[)/m);
  fs.writeFileSync(file,sections.filter(s=>!s.startsWith('[mcp_servers.'+args[2]+']')).join(''));
 }
 `,
    { mode: 0o755 },
  );
  clearTaskAuthPreparationState('fix2-grok');
  const runner = {
    volumeExists: async () => true,
    run: async (opts: DockerRunOpts) => {
      const script = opts.cmd[2]!.replaceAll('/home/node', home).replaceAll(
        GIT_MCP_PYTHON,
        '/usr/bin/python3',
      );
      const done = spawnSync('sh', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH },
      });
      return {
        exitCode: done.status,
        stdout: done.stdout,
        stderr: done.stderr,
        durationMs: 0,
        timedOut: false,
      };
    },
  } as unknown as DockerRunner;
  expect(await mergeCliMcpIntoTaskVolume('fix2-grok', 'grok', 'fixture', [], runner)).toBe(true);
  expect(readFileSync(config, 'utf8')).toBe(own);
  const calls = readFileSync(join(root, 'calls'), 'utf8');
  expect(calls).toContain('remove git');
  expect(calls).toContain('remove prior-repo');
  expect(calls).not.toContain('remove user-own');
  expect(calls).not.toContain('remove postgres');
});

it.each([true, false])('D2 Codex admitted=%s preserves postgres config', (admitted) => {
  const { root, run } = fixture();
  const own = '[mcp_servers.postgres]\ncommand="pg"\n';
  writeFileSync(join(root, 'config.toml'), own);
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.CODEX_HOME + '/config.toml';
const args = process.argv.slice(2);
if (args[1] === 'list') process.stdout.write('[{"name":"postgres"}]');
if (args[1] === 'remove' && args[2] === 'postgres') fs.writeFileSync(file, '');
`,
    { mode: 0o755 },
  );
  expect(run(admitted).status).toBe(0);
  expect(readFileSync(join(root, 'config.toml'), 'utf8')).toBe(own);
});
