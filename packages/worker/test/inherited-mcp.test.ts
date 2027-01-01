import { runGrokMerge } from './support/grok-merge.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  mergeCliMcpIntoTaskVolume,
  mergeGeminiMcpIntoSettings,
} from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';

it.each(['grok', 'gemini'] as const)(
  'clears unmarked terminal git from the %s task copy',
  async (provider) => {
    const root = mkdtempSync(join(tmpdir(), 'inherited-mcp-'));
    try {
      const home = provider === 'grok' ? join(root, 'cli-home', '.grok') : join(root, 'home');
      mkdirSync(home, { recursive: true });
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
      writeFileSync(join(root, 'bin/chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(
        join(root, 'bin/grok'),
        `#!/usr/bin/env node
const fs = require('node:fs');
const file = ${JSON.stringify(join(home, 'config.toml'))};
const args = process.argv.slice(2);
if (args[1] !== 'remove') process.exit(44);
const sections = fs.readFileSync(file, 'utf8').split(/(?=^\\[)/m);
fs.writeFileSync(file, sections.filter(s => !s.startsWith('[mcp_servers.' + args[2] + ']')).join(''));
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(home, 'config.toml'),
        'theme = "dark 🌙"\n[plugins]\nexample = true\n[mcp_servers.git]\ncommand = "git-server"\n[mcp_servers."inherited.url"]\nurl = "http://example.invalid"\n',
      );
      writeFileSync(
        join(home, 'settings.json'),
        JSON.stringify({ theme: 'dark', mcpServers: { git: { command: 'git-server' } } }),
      );
      const runner = {
        volumeExists: async () => true,
        run: async (opts: DockerRunOpts) => {
          const env = { ...process.env, PATH: `${root}/bin:${process.env.PATH}` };
          const done =
            provider === 'grok'
              ? runGrokMerge(opts, root, env)
              : spawnSync('sh', ['-c', opts.cmd[2]!.replaceAll('/vol', home)], {
                  encoding: 'utf8',
                  input: opts.stdinPrompt,
                  env,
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
      if (provider === 'grok') {
        expect(await mergeCliMcpIntoTaskVolume(root, provider, 'fixture', [], runner)).toBe(true);
        const parsed = spawnSync(
          '/usr/bin/python3',
          [
            '-c',
            'import tomllib,json,sys; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))',
            join(home, 'config.toml'),
          ],
          { encoding: 'utf8' },
        );
        expect(parsed.status).toBe(0);
        const config = JSON.parse(parsed.stdout);
        expect(config.mcp_servers).toEqual({ 'inherited.url': { url: 'http://example.invalid' } });
        expect(config.plugins).toEqual({ example: true });
        expect(config.theme).toBe('dark 🌙');
      } else {
        expect(await mergeGeminiMcpIntoSettings(root, {}, runner, { clear: true })).toBe(true);
        const config = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
        expect(config.mcpServers).toEqual({});
        expect(config.theme).toBe('dark');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
