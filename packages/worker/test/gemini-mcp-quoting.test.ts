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
it('merges quoted Gemini server data verbatim without executing shell content', async () => {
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
  writeFileSync(
    join(root, 'vol/settings.json'),
    JSON.stringify({ selectedAuthType: 'fixture', mcpServers: { own: {} } }),
  );
  let stderr = '';
  clearTaskAuthPreparationState('fix3-quoting');
  const runner = {
    volumeExists: async () => true,
    run: async (opts: DockerRunOpts) => {
      const result = spawnSync('sh', ['-c', opts.cmd[2]!.replaceAll('/vol', join(root, 'vol'))], {
        encoding: 'utf8',
        env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH },
      });
      stderr = result.stderr;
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
  expect(applied, stderr).toBe(true);
  expect(JSON.parse(readFileSync(join(root, 'vol/settings.json'), 'utf8'))).toEqual({
    selectedAuthType: 'fixture',
    mcpServers: { own: {}, ...servers },
  });
});
