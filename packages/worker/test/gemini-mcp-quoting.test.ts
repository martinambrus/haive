import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  mergeGeminiMcpIntoSettings,
  clearTaskAuthPreparationState,
} from '../src/sandbox/task-auth-volume.js';
import type { DockerRunner, DockerRunOpts } from '../src/sandbox/docker-runner.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const inputs = ['complete', 'short', 'oversized'];
it.each(inputs)('T994.93 checks quoted Gemini settings on stdin (%s)', async (mode) => {
  const root = mkdtempSync(join(tmpdir(), 'gemini-quote-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'vol'));
  for (const [name, body] of [
    ['chown', 'exit 0'],
    ['runuser', 'shift 3\nexec "$@"'],
  ]) {
    writeFileSync(join(root, 'bin', name!), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const sentinel = join(root, 'sentinel');
  const value = `'$(touch ${sentinel})' \`touch ${sentinel}\`\nnext`;
  const servers = { "repo's-server": { command: 'node', args: [value], env: { VALUE: value } } };
  const settings = join(root, 'vol/settings.json');
  const previous = JSON.stringify({ selectedAuthType: 'fixture', mcpServers: { own: {} } });
  writeFileSync(settings, previous);
  clearTaskAuthPreparationState('fix3-quoting');
  const runner = {
    volumeExists: async () => true,
    run: async (opts: DockerRunOpts) => {
      const payload = opts.stdinPrompt ?? '';
      const input = mode === 'short' ? '{}' : mode === 'oversized' ? payload + ' ' : payload;
      const result = spawnSync('sh', ['-c', opts.cmd[2]!.replaceAll('/vol', join(root, 'vol'))], {
        encoding: 'utf8',
        input,
        env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH },
      });
      expect(opts.cmd.join('\0').includes(sentinel)).toBe(false);
      expect(opts.env).toBeUndefined();
      expect(payload === JSON.stringify(servers)).toBe(true);
      return {
        exitCode: result.status,
        stderr: result.stderr,
        stdout: result.stdout,
        durationMs: 0,
        timedOut: false,
      };
    },
  } as unknown as DockerRunner;
  const applied = await mergeGeminiMcpIntoSettings('fix3-quoting', servers, runner);
  expect(existsSync(sentinel)).toBe(false);
  if (mode !== 'complete') {
    expect(applied).toBe(false);
    expect(readFileSync(settings, 'utf8')).toBe(previous);
    expect(existsSync(join(root, 'vol/.haive-mcp-managed'))).toBe(false);
    return;
  }
  expect(applied).toBe(true);
  expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
    selectedAuthType: 'fixture',
    mcpServers: { own: {}, ...servers },
  });
});
