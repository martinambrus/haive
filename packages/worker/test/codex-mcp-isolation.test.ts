import { promisify } from 'node:util';
import { codexMcpInventory, codexMcpPrelude } from '../src/sandbox/codex-mcp.js';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import { expandPrivateCopies } from '../src/sandbox/sandbox-runner.js';
import {
  resolveTaskAuthMounts,
  mergeCliMcpIntoTaskVolume,
} from '../src/sandbox/task-auth-volume.js';
import { resolveMcpExtraFiles } from '../src/queues/cli-exec/resolvers.js';
import { emptyMcpSurface } from '../src/sandbox/mcp-surface.js';

vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  mergeCliMcpIntoTaskVolume: vi.fn(async () => true),
}));
vi.mock('../src/sandbox/mcp-surface.js', async (original) => ({
  ...(await original<object>()),
  resolveMcpSurface: vi.fn(async () => ({ ...emptyMcpSurface(), hasGitDirectory: true })),
}));
vi.mock('../src/sandbox/git-mcp-pin.js', async (original) => ({
  ...(await original<object>()),
  imageCarriesGitMcp: vi.fn(async () => true),
}));
const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  ['scratch', 'full', false, false],
  ['snapshot', 'full', false, true],
  ['snapshot', 'none', false, true],
  ['repository', 'full', true, true],
] as const)(
  'gives a %s/%s Codex run its own exact MCP inventory',
  async (kind, profile, git, hasRepo) => {
    vi.spyOn(configService, 'getNumber').mockImplementation(async (_key, value) => value!);
    const result = await resolveMcpExtraFiles(
      null as never,
      'task',
      'codex',
      '/haive/workdir',
      'fixture-image',
      profile,
      false,
      hasRepo,
      undefined,
      kind,
    );
    const file = result.files.find((f) => f.containerPath === '/haive/codex-mcp.json');
    expect(file).toBeDefined();
    const argv = JSON.parse(file!.content) as Array<{ argv: string[] }>;
    expect(argv.some(({ argv: args }) => args.includes('git'))).toBe(git);
    expect(mergeCliMcpIntoTaskVolume).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'isolates two inventories sharing one task home (shared-home negative control: %s)',
  async (forceShared) => {
    const root = mkdtempSync(join(tmpdir(), 'codex-mcp-isolation-'));
    roots.push(root);
    const source = join(root, 'source');
    const bin = join(root, 'bin');
    mkdirSync(source);
    mkdirSync(bin);
    // The fake CLI owns its config format, just as Codex owns TOML in production.
    const inherited = JSON.stringify({
      theme: 'dark',
      servers: { git: {}, stale: {}, 'haive-claims': {} },
    });
    writeFileSync(join(source, 'config.toml'), inherited);
    writeFileSync(
      join(bin, 'codex'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = process.env.CODEX_HOME + '/config.toml';
const config = JSON.parse(fs.readFileSync(path, 'utf8'));
const args = process.argv.slice(2);
if (args[1] === 'list') process.stdout.write(JSON.stringify(Object.keys(config.servers).map(name => ({name}))));
else {
  if (args[1] === 'remove') delete config.servers[args[2]];
  else config.servers[args[2]] = {args};
  fs.writeFileSync(path, JSON.stringify(config));
}
`,
      { mode: 0o755 },
    );
    const inventories = [[], [{ name: 'git', argv: ['mcp', 'add', 'git', '--', 'git-server'] }]];
    // Both runs receive the SAME production mount and target. Model reads are held until
    // both preludes have finished, so shared config cannot pass just by winning a race.
    const taskMounts = resolveTaskAuthMounts('codex', 'fixture');
    const expanded = expandPrivateCopies(taskMounts, true);
    const target = taskMounts.find((m) => m.privateCopy)!.target;
    const privateMount = expanded.mounts.find((m) => m.target === target);
    const homes: string[] = [];
    const check = async () => {
      await Promise.all(
        inventories.map(async (inventory, i) => {
          const home =
            privateMount?.tmpfs && !forceShared
              ? join(root, `container-${i}`)
              : join(root, 'shared');
          homes.push(home);
          mkdirSync(home, { recursive: true });
          const file = join(root, `inventory-${i}.json`);
          writeFileSync(file, JSON.stringify(inventory));
          const seed = expanded.seed
            .replaceAll('/haive/private-copy/0/.', source + '/.')
            .replaceAll(target, home)
            .replaceAll('/haive/codex-mcp.json', file);
          await promisify(execFile)('flock', [join(root, 'prelude-lock'), 'sh', '-c', seed], {
            encoding: 'utf8',
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          });
          return home;
        }),
      ).then((runHomes) => {
        for (const [i, home] of runHomes.entries()) {
          const config = JSON.parse(readFileSync(join(home, 'config.toml'), 'utf8'));
          expect(Object.keys(config.servers)).toEqual(i ? ['stale', 'git'] : ['stale']);
          expect(config.theme).toBe('dark');
        }
      });
    };
    if (forceShared) await expect(check()).rejects.toMatchObject({ name: 'AssertionError' });
    else await check();
    expect(readFileSync(join(source, 'config.toml'), 'utf8')).toBe(inherited);
  },
);

it.each(['list', 'remove'])('stops before the model when native MCP %s fails', (operation) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-mcp-failure-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  const file = join(root, 'inventory.json');
  writeFileSync(
    file,
    codexMcpInventory([{ name: 'current', command: 'server', args: [] }]).content,
  );
  writeFileSync(
    join(root, 'bin/codex'),
    `#!/bin/sh
[ "$2" != '${operation}' ] || exit 1
if [ "$2" = list ]; then echo '[{"name":"git"}]'; fi
`,
    { mode: 0o755 },
  );
  const prelude = codexMcpPrelude(root, true).replaceAll('/haive/codex-mcp.json', file);
  const result = spawnSync('sh', ['-c', prelude + 'echo MODEL_STARTED'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
  expect(result.status).toBe(98);
  expect(result.stdout).not.toContain('MODEL_STARTED');
});

it('refuses list and add before login admission', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-admission-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'inventory.json'), '[]');
  writeFileSync(join(root, 'calls'), '');
  writeFileSync(join(root, 'bin/codex'), `#!/bin/sh\necho \"$2\" >> '${root}/calls'\necho '[]'\n`, {
    mode: 0o755,
  });
  const prelude = codexMcpPrelude(root).replaceAll(
    '/haive/codex-mcp.json',
    join(root, 'inventory.json'),
  );
  const result = spawnSync('sh', ['-c', prelude], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
  expect(readFileSync(join(root, 'calls'), 'utf8')).not.toMatch(/list|add/);
  expect(result.status).toBe(0);
});

it.each([false, true])('reports a failed add and only stops required entries (%s)', (required) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-required-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  const file = join(root, 'inventory.json');
  writeFileSync(
    file,
    codexMcpInventory(
      [{ name: 'haive-custom', command: 'node', args: [], env: { TOKEN: 'PRIVATE_SENTINEL' } }],
      required ? { 'haive-custom': 'custom-tools-unwired: house_rules' } : {},
    ).content,
  );
  writeFileSync(
    join(root, 'bin/codex'),
    '#!/bin/sh\nif [ "$2" = list ]; then echo "[]"; else echo "add failed PRIVATE_SENTINEL" >&2; exit 7; fi\n',
    { mode: 0o755 },
  );
  const result = spawnSync(
    'sh',
    [
      '-c',
      codexMcpPrelude(root, true).replaceAll('/haive/codex-mcp.json', file) + 'echo MODEL_STARTED',
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` } },
  );
  expect(result.status).toBe(required ? 98 : 0);
  expect(result.stderr).toContain('haive-custom');
  expect(result.stderr).toContain('mcp add');
  expect(result.stderr).toContain('7');
  expect(result.stderr).toContain('add failed [redacted]');
  expect(result.stderr).not.toContain('PRIVATE_SENTINEL');
  if (required) expect(result.stderr).toContain('custom-tools-unwired');
});

it('purges an unadmitted private home from TOML without list or add', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-unadmitted-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'inventory.json'), '[]');
  writeFileSync(
    join(root, 'config.toml'),
    '[mcp_servers.git]\ncommand="git-server"\n[mcp_servers."dotted.name"]\nurl="http://example.invalid"\n',
  );
  writeFileSync(
    join(root, 'bin/codex'),
    '#!/bin/sh\n[ "$2" = remove ] || exit 44\necho "removed $3"\n',
    { mode: 0o755 },
  );
  const script = codexMcpPrelude(root).replaceAll(
    '/haive/codex-mcp.json',
    join(root, 'inventory.json'),
  );
  const result = spawnSync('sh', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
  });
  expect(result.status).toBe(0);
  // Native stdout is captured; exit 0 proves that only remove reached the stub.
  expect(result.stderr).toBe('');
});

it('refactor parity keeps copy, credential links and native MCP in that order', () => {
  const seed = expandPrivateCopies(
    resolveTaskAuthMounts('codex', 'parity'),
    true,
    '/custom/codex',
  ).seed;
  expect(seed.indexOf('cp -a')).toBeGreaterThanOrEqual(0);
  expect(seed.indexOf('cp -a')).toBeLessThan(seed.indexOf('ln -s'));
  expect(seed.indexOf('ln -s')).toBeLessThan(seed.indexOf('/custom/codex'));
  expect(seed).toContain('exit 97');
  expect(seed).toContain('exit 98');
});
