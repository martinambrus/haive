import { afterEach, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CODEX_MCP_COMMAND_TIMEOUT_MS,
  CODEX_MCP_PREPARATION_MS,
  codexMcpInventory,
  codexMcpPrelude,
} from '../src/sandbox/codex-mcp.js';
import { expandPrivateCopies } from '../src/sandbox/sandbox-runner.js';
import { resolveTaskAuthMounts } from '../src/sandbox/task-auth-volume.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A home whose PATH holds only node, so a bare `codex` lookup cannot reach the host's binary. */
function fixture(codexBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'codex-command-'));
  roots.push(root);
  mkdirSync(join(root, 'nodebin'));
  mkdirSync(join(root, 'custom'));
  symlinkSync(process.execPath, join(root, 'nodebin/node'));
  writeFileSync(
    join(root, 'inventory.json'),
    codexMcpInventory([{ name: 'after', command: 'node', args: [] }]).content,
  );
  const command = join(root, 'custom/configured-codex');
  writeFileSync(command, `#!/bin/sh\n${codexBody}\n`, { mode: 0o755 });
  return { root, command };
}

function run(root: string, prelude: string) {
  return spawnSync(
    '/bin/sh',
    ['-c', prelude.replaceAll('/haive/codex-mcp.json', join(root, 'inventory.json'))],
    { encoding: 'utf8', env: { PATH: join(root, 'nodebin') } },
  );
}

it('pins the production preparation bounds', () => {
  expect(CODEX_MCP_PREPARATION_MS).toBe(60_000);
  expect(CODEX_MCP_COMMAND_TIMEOUT_MS).toBe(15_000);
  const prelude = codexMcpPrelude('/home/node/.codex');
  expect(prelude).toContain('const remaining = 60000 -');
  expect(prelude).toContain('timeout: Math.min(15000, remaining)');
});

it('runs the configured Codex command, which a bare codex lookup would miss', () => {
  const missing = fixture('exit 0');
  // Negative control: the default bare command is not on PATH, so the unadmitted run fails.
  expect(run(missing.root, codexMcpPrelude(missing.root, false)).status).toBe(98);

  const { root, command } = fixture('echo "$*" >> "$0.calls"; exit 0');
  const result = run(root, codexMcpPrelude(root, false, command));
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(command + '.calls', 'utf8')).toContain('mcp remove');
  expect(readFileSync(join(root, 'config.toml'), 'utf8')).toContain('[mcp_servers.after]');
});

it('fails the preparation when one Codex command outlives its limit', () => {
  // Without the limit, the 5 s command exits 0 and the run succeeds; killed, it has no status.
  const { root, command } = fixture('exec /bin/sleep 5');
  const result = run(root, codexMcpPrelude(root, false, command, { commandTimeoutMs: 100 }));
  expect(result.status).toBe(98);
  expect(result.stderr).toContain('exited null');
  expect(existsSync(join(root, 'config.toml'))).toBe(false);
});

it('fails before any command once the preparation deadline is spent', () => {
  const { root, command } = fixture('echo "$*" >> "$0.calls"; exit 0');
  const result = run(root, codexMcpPrelude(root, false, command, { preparationMs: 0 }));
  expect(result.status).toBe(98);
  expect(result.stderr).toContain('Codex MCP preparation deadline exceeded');
  expect(existsSync(command + '.calls')).toBe(false);
});

it('an optional server whose own arguments end with --env does not fail the run', () => {
  const { root, command } = fixture('exit 0');
  writeFileSync(
    join(root, 'inventory.json'),
    codexMcpInventory([
      { name: 'tail-env', command: 'node', args: ['--env'], env: { API_TOKEN: 'synthetic-value' } },
    ]).content,
  );
  const result = run(root, codexMcpPrelude(root, false, command));
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(root, 'config.toml'), 'utf8')).toContain('[mcp_servers.tail-env]');
});

it('passes the resolved Codex command into the private-home prelude', () => {
  const wrapper = '/haive/wrappers/fixture/wrapper.sh';
  const seed = expandPrivateCopies(resolveTaskAuthMounts('codex', 'fixture'), false, wrapper).seed;
  expect(seed).toContain(`spawnSync(${JSON.stringify(wrapper)}, args`);
  expect(seed).not.toContain(`spawnSync("codex"`);
});
