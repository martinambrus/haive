import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { SERENA_MCP_OFF_MARKER } from '../src/sandbox/serena-mcp-pin.js';

const ONE_FILE_PYTHON = `import os
from solidlsp.ls import SolidLanguageServer as S
walk = S.request_full_symbol_tree
def one_file(self, within_relative_path=None):
    if not within_relative_path or os.path.isdir(os.path.join(self.repository_root_path, within_relative_path)):
        raise ValueError("relative_path must name one file. To find a definition by name, search the text first (rag_search or grep), then pass that file.")
    return walk(self, within_relative_path)
S.request_full_symbol_tree = one_file
from serena.cli import top_level
top_level()`;

const asset = (name: string) => fileURLToPath(new URL(`../sandbox-image/${name}`, import.meta.url));

/** The launcher run from a copy of the baked layout, with a python that only records the start. */
async function withLauncher(
  run: (ctx: {
    project: string;
    root: string;
    start: () => { status: number | null; stderr: string };
    recorded: () => Promise<{ argv: string[]; env: Record<string, string> } | null>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'serena-root-'));
  const project = await mkdtemp(join(tmpdir(), 'serena-project-'));
  const record = join(root, 'record');
  let home: string | undefined;
  try {
    await Promise.all(
      ['bin', 'config', 'venv/bin'].map((d) => mkdir(join(root, d), { recursive: true })),
    );
    await copyFile(asset('serena-launch.sh'), join(root, 'bin', 'haive-serena'));
    for (const name of [
      'serena-config',
      'serena-project',
      'serena-context',
      'serena-mode',
      'serena-system-prompt',
    ])
      await copyFile(asset(`${name}.json`), join(root, 'config', `${name}.json`));
    await writeFile(
      join(root, 'venv', 'bin', 'python'),
      `#!/bin/sh\nif [ "$4" = start-mcp-server ]; then env > '${record}.env'; printf '%s\\0' "$@" > '${record}.argv'; exit 0; fi\nexec python3 "$@"\n`,
      { mode: 0o755 },
    );
    await run({
      project,
      root,
      start: () =>
        spawnSync('/bin/sh', [join(root, 'bin', 'haive-serena'), project], {
          env: { PATH: process.env.PATH, TMPDIR: project, SERENA_HOME: project },
          encoding: 'utf8',
          timeout: 15_000,
        }),
      recorded: async () => {
        if (!existsSync(`${record}.argv`)) return null;
        const env = Object.fromEntries(
          (await readFile(`${record}.env`, 'utf8'))
            .split('\n')
            .filter(Boolean)
            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
        );
        home = env.SERENA_HOME;
        return { argv: (await readFile(`${record}.argv`, 'utf8')).split('\0').slice(0, -1), env };
      },
    });
  } finally {
    if (home?.startsWith('/tmp/haive-serena.')) await rm(home, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
}

it('writes a private SERENA_HOME and starts the server read-only, leaving the project alone', async () => {
  await withLauncher(async ({ project, root, start, recorded }) => {
    await writeFile(join(project, 'index.php'), '<?php\n');
    const result = start();
    expect(result.status, result.stderr).toBe(0);
    const { argv, env } = (await recorded())!;
    const home = env.SERENA_HOME!;
    expect(home).toMatch(/^\/tmp\/haive-serena\.[A-Za-z0-9]{6}$/);
    expect(env.SERENA_USAGE_REPORTING).toBe('false');
    expect(env.TMPDIR).toBe(`${home}/tmp`);
    for (const dir of ['project/.serena', 'prompt_templates', 'language_servers/static', 'tmp'])
      expect(existsSync(`${home}/${dir}`), dir).toBe(true);

    const config = JSON.parse(await readFile(`${home}/serena_config.yml`, 'utf8'));
    expect(config).toEqual({
      ...JSON.parse(await readFile(asset('serena-config.json'), 'utf8')),
      project_serena_folder_location: `${home}/project/.serena`,
    });
    expect(await readFile(`${home}/project/.serena/project.yml`, 'utf8')).toBe(
      await readFile(asset('serena-project.json'), 'utf8'),
    );
    expect(await readFile(`${home}/prompt_templates/system_prompt.yml`, 'utf8')).toBe(
      await readFile(asset('serena-system-prompt.json'), 'utf8'),
    );
    expect(argv).toEqual([
      '-I',
      '-c',
      ONE_FILE_PYTHON,
      'start-mcp-server',
      '--project',
      project,
      '--context',
      `${root}/config/serena-context.json`,
      '--mode',
      `${root}/config/serena-mode.json`,
      '--agent-interface',
      'tools',
      '--transport',
      'stdio',
      '--enable-web-dashboard',
      'false',
      '--open-web-dashboard',
      'false',
      '--enable-gui-log-window',
      'false',
    ]);
    expect(await readdir(project)).toEqual(['index.php']);
  });
});

it('refuses a repository root and starts once the worktree directory is gone', async () => {
  await withLauncher(async ({ project, start, recorded }) => {
    await mkdir(join(project, '.haive', 'worktrees'), { recursive: true });
    const refused = start();
    expect(refused.status).toBe(1);
    expect(refused.stderr.trim().split('\n')).toHaveLength(1);
    expect(refused.stderr).toContain('repository root');
    expect(await recorded()).toBeNull();

    await rm(join(project, '.haive', 'worktrees'), { recursive: true });
    expect(start().status).toBe(0);
    expect(await recorded()).not.toBeNull();
  });
});

it('refuses a run whose navigation is turned off', async () => {
  await withLauncher(async ({ root, start, recorded }) => {
    const launcher = join(root, 'bin', 'haive-serena');
    const script = await readFile(launcher, 'utf8');
    expect(script).toContain(SERENA_MCP_OFF_MARKER);
    const marker = join(root, 'serena-off');
    await writeFile(launcher, script.replaceAll(SERENA_MCP_OFF_MARKER, marker));
    await writeFile(marker, '');
    const refused = start();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('navigation turned off');
    expect(await recorded()).toBeNull();

    await rm(marker);
    expect(start().status).toBe(0);
  });
});

it('fails without a project directory', async () => {
  await withLauncher(async ({ root, recorded }) => {
    const result = spawnSync('/bin/sh', [join(root, 'bin', 'haive-serena')], { timeout: 15_000 });
    expect(result.status).not.toBe(0);
    expect(await recorded()).toBeNull();
  });
});
