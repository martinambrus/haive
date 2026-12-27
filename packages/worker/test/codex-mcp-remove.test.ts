import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { codexMcpInventory, codexMcpPrelude } from '../src/sandbox/codex-mcp.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
it.each([
  'optional',
  'required-remove',
  'required-reserved-remove',
  'required-append',
  'marker-optional',
  'marker-absent',
  'marker-required',
])('unadmitted Codex handles %s failure with the server cause', (mode) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-remove-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  const name =
    mode === 'required-reserved-remove'
      ? 'haive-custom'
      : mode === 'required-append'
        ? 'valid'
        : 'a b';
  const cause = 'Required fixture unavailable';
  const optional = ['optional', 'marker-optional', 'marker-absent'].includes(mode);
  if (mode.startsWith('marker-')) writeFileSync(join(root, '.haive-mcp-managed'), name + '\n');
  writeFileSync(
    join(root, 'inventory.json'),
    codexMcpInventory(
      [
        ...(mode === 'marker-absent'
          ? []
          : [{ name, command: 'node', args: [], env: { API_TOKEN: 'synthetic-secret' } }]),
        { name: 'after', command: 'node', args: [] },
      ],
      optional ? {} : { [name]: cause },
    ).content,
  );
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
if [ "$2" = remove ] && { [ "$3" = 'a b' ] || { [ "$3" = 'haive-custom' ] && [ "$FAIL_RESERVED" = 1 ]; }; }; then echo 'invalid name synthetic-secret' >&2; exit 1; fi
exit 0
`,
    { mode: 0o755 },
  );
  if (mode === 'required-append') mkdirSync(join(root, 'config.toml'));
  const result = spawnSync(
    'sh',
    [
      '-c',
      codexMcpPrelude(root, false).replaceAll(
        '/haive/codex-mcp.json',
        join(root, 'inventory.json'),
      ),
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: join(root, 'bin') + ':' + process.env.PATH,
        API_TOKEN: 'synthetic-secret',
        FAIL_RESERVED: mode === 'required-reserved-remove' ? '1' : '0',
      },
    },
  );
  expect(result.stderr).not.toContain('synthetic-secret');
  if (optional) {
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('invalid name');
    expect(result.stderr).toContain('remove failed');
    expect(readFileSync(join(root, 'config.toml'), 'utf8')).toContain('[mcp_servers.after]');
    expect(readFileSync(join(root, 'config.toml'), 'utf8')).not.toContain('a b');
  } else {
    expect(result.status).toBe(98);
    expect(result.stderr).toContain(cause);
    if (mode === 'required-remove' || mode === 'required-reserved-remove')
      expect(existsSync(join(root, 'config.toml'))).toBe(false);
  }
});

it('unadmitted Codex fails the run when a reserved server with no cause cannot be removed', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-remove-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(
    join(root, 'inventory.json'),
    codexMcpInventory([{ name: 'after', command: 'node', args: [] }], {}).content,
  );
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
if [ "$2" = remove ] && [ "$3" = git ]; then exit 1; fi
exit 0
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    'sh',
    [
      '-c',
      codexMcpPrelude(root, false).replaceAll(
        '/haive/codex-mcp.json',
        join(root, 'inventory.json'),
      ),
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH } },
  );
  // An inherited `git` that stays would reach a run Haive never wired it for.
  expect(result.status, result.stderr).toBe(98);
  expect(existsSync(join(root, 'config.toml'))).toBe(false);
});
