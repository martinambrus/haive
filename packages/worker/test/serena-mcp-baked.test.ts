import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { composeSandboxImage, type ComposeInput } from '../src/sandbox/image-composer.js';
import baseline from './fixtures/pre-serena-outputs.json' with { type: 'json' };
import { buildLspLayer } from '../src/sandbox/lsp-layer.js';
import { sandboxCoreIdentity } from '../src/sandbox/sandbox-core-image.js';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const imageFile = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../sandbox-image/${name}`, import.meta.url)), 'utf8');
const installScript = fileURLToPath(
  new URL('../sandbox-image/install-serena-mcp.sh', import.meta.url),
);

/** Runs the installer on a PATH holding only the tools it may use before it downloads anything, with
 *  a stubbed `getconf`, and its `/opt` tree moved under a temp dir. No curl is on that PATH, so a
 *  run that gets past the libc guard stops at the curl check. */
async function runInstaller(libcRelease: string | null) {
  const dir = await mkdtemp(join(tmpdir(), 'serena-libc-'));
  try {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const stub = libcRelease === null ? 'exit 1' : `echo "${libcRelease}"`;
    await writeFile(join(bin, 'getconf'), `#!/bin/sh\n${stub}\n`, { mode: 0o755 });
    for (const tool of ['cat', 'cut', 'dirname', 'head', 'mkdir', 'sed', 'sha256sum', 'sort'])
      await symlink(`/usr/bin/${tool}`, join(bin, tool));
    const image = join(dir, 'context');
    await cp(fileURLToPath(new URL('../sandbox-image/', import.meta.url)), image, {
      recursive: true,
    });
    const source = await readFile(installScript, 'utf8');
    expect(source).toContain('root="/opt/haive-serena-$version"');
    const script = join(image, 'install-serena-mcp.sh');
    await writeFile(
      script,
      source.replace('root="/opt/haive-serena-$version"', `root="${dir}/haive-serena-$version"`),
    );
    const result = spawnSync('/bin/sh', [script], { env: { PATH: bin }, encoding: 'utf8' });
    const marker = await readFile(join(dir, 'haive-serena-2.1.0', 'install.skipped'), 'utf8').catch(
      () => null,
    );
    return { status: result.status, stderr: result.stderr, stdout: result.stdout, marker };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const input: ComposeInput = {
  envTemplateDockerfile: null,
  provider: { name: 'codex', cliVersion: '0.167.2', sandboxDockerfileExtra: null },
};
// Kept runnable against the pre-feature composer to demonstrate the missing layer first.
const selected = (provider = input.provider.name, servers: string[] = ['typescript', 'php']) =>
  composeSandboxImage({
    ...input,
    provider: { ...input.provider, name: provider },
    serenaLspServers: servers,
  } as ComposeInput);

describe('P1 Serena install controls', () => {
  it('pins the release, commit, hashed dependencies and build dependencies together', async () => {
    const pin = await import('../src/sandbox/serena-mcp-pin.js');
    const lock = imageFile('serena-mcp-requirements.txt');
    expect(pin.SERENA_MCP_VERSION).toBe('2.1.0');
    expect(lock).toContain(`# serena-agent==${pin.SERENA_MCP_VERSION}`);
    expect(lock).toContain('5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc');
    const requirements = lock
      .replace(/\\\n/g, ' ')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    for (const line of requirements) expect(line).toMatch(/--hash=sha256:[a-f0-9]{64}/);
    expect(lock).toMatch(/^hatchling==/m);
    expect(imageFile('install-serena-mcp.sh')).toContain('--no-build-isolation');
    expect(imageFile('install-serena-mcp.sh')).toContain('--require-hashes');
  });

  it('emits a version label, digest, isolated interpreter and launcher, with no TypeScript tree', () => {
    expect(selected().requiresSerenaMcpContext).toBe(true);
    expect(composeSandboxImage(input).requiresSerenaMcpContext).toBeUndefined();
    const body = selected().dockerfileBody;
    expect(body).toContain('LABEL haive.serena-mcp="2.1.0"');
    expect(body).toMatch(/# haive-serena-mcp-context: sha256:[a-f0-9]{64}/);
    expect(body).toContain('serena-launch.sh');
    expect(body).not.toContain('serena-typescript');
    const script = imageFile('install-serena-mcp.sh');
    expect(script).toContain('3.13.15');
    expect(script).not.toMatch(/\bnpm\b|ts_tree/);
    expect(body).toContain('--ignore-scripts --no-audit --no-fund intelephense@1.18.5');
    expect(body).toContain('trap');
    expect(script).toContain('LICENSE');
    expect(script).toContain('https://github.com/oraios/serena');
  });

  it('builds no layer for a selection without intelephense', () => {
    const none = selected('codex', []);
    const ts = selected('codex', ['typescript']);
    expect(ts.dockerfileBody).not.toContain('haive.serena-mcp');
    expect(ts.requiresSerenaMcpContext).toBeUndefined();
    expect(ts.tag).toBe(none.tag);
    for (const servers of [['php'], ['intelephense'], ['typescript', 'php']])
      expect(selected('codex', servers).dockerfileBody).toContain('haive.serena-mcp');
  });

  it('joins the tag only for MCP-capable non-LSP providers with a selection', () => {
    for (const name of ['codex', 'gemini', 'antigravity'] as const) {
      expect(selected(name).dockerfileBody).toContain('haive.serena-mcp');
      expect(selected(name).tag).not.toBe(selected(name, []).tag);
    }
    for (const name of [
      'claude-code',
      'zai',
      'grok',
      'ollama',
      'muse',
      'openrouter',
      'amp',
    ] as const)
      expect(selected(name).dockerfileBody).not.toContain('haive.serena-mcp');
    expect(composeSandboxImage(input).dockerfileBody).not.toContain('haive.serena-mcp');
  });

  it('keeps existing Claude plugin Dockerfiles byte-identical to origin/main', () => {
    for (const { servers, sha256: expected } of baseline.lsp)
      expect(sha256(buildLspLayer(servers))).toBe(expected);
    for (const { name, servers, sha256: expected, tag } of baseline.composer) {
      const original: ComposeInput = {
        ...input,
        provider: { ...input.provider, name: name as ComposeInput['provider']['name'] },
        lspInstallContractVersion: name === 'grok' ? 1 : 2,
        lspServers: servers,
      };
      const result = composeSandboxImage({ ...original, serenaLspServers: servers });
      expect(sha256(result.dockerfileBody)).toBe(expected);
      expect(result.tag).toBe(tag);
      expect(result).toEqual(composeSandboxImage(original));
    }
  });

  it('never trusts a task path and bakes the measured read-only configuration', () => {
    const config = parse(imageFile('serena-config.json'));
    const project = parse(imageFile('serena-project.json'));
    expect(config.trusted_project_path_patterns).toEqual([]);
    expect(config.ls_specific_settings).toEqual({
      php: {
        ls_path: '/usr/local/bin/intelephense',
        file_filter: ['.inc', '.module', '.install', '.theme', '.profile'],
        maxMemory: 1536,
      },
    });
    expect(project.language_servers).toEqual(['php']);
    expect(project.read_only).toBe(true);
    expect(project.initial_prompt).toBe('');
    expect(project.excluded_tools).toEqual(config.excluded_tools);
    expect(config.excluded_tools).toEqual([...config.excluded_tools].sort());
    for (const name of [
      'find_file',
      'find_implementations',
      'list_dir',
      'read_file',
      'search_for_pattern',
    ])
      expect(config.excluded_tools).toContain(name);
    for (const name of [
      'get_symbols_overview',
      'find_symbol',
      'find_referencing_symbols',
      'find_declaration',
      'get_diagnostics_for_file',
    ])
      expect(config.excluded_tools).not.toContain(name);
    for (const name of [
      'execute_shell_command',
      'serena_repl',
      'initial_instructions',
      'onboarding',
      'write_memory',
      'rename_symbol',
    ])
      expect(config.excluded_tools).toContain(name);
    expect(config.web_dashboard).toBe(false);
    expect(config.web_dashboard_open_on_launch).toBe(false);
    expect(config.gui_log_window).toBe(false);
    expect(parse(imageFile('serena-context.json')).prompt).toBe('');
    expect(parse(imageFile('serena-mode.json')).prompt).toBe('');
    expect(parse(imageFile('serena-system-prompt.json')).prompts).toEqual({
      connection_prompt: '',
      system_prompt: '',
    });
    expect(selected().dockerfileBody).toContain('ENV SERENA_USAGE_REPORTING=false');
  });

  it('ties executable paths and source notices to the pinned inputs, after runtime tools', async () => {
    const { SERENA_MCP_LAUNCHER, SERENA_MCP_ROOT } =
      await import('../src/sandbox/serena-mcp-pin.js');
    expect(SERENA_MCP_LAUNCHER).toBe(`${SERENA_MCP_ROOT}/bin/haive-serena`);
    const script = imageFile('install-serena-mcp.sh');
    expect(script).toContain('"$root/bin/haive-serena"');
    const commit = /github.com\/oraios\/serena\/archive\/([a-f0-9]{40})/.exec(
      imageFile('serena-mcp-requirements.txt'),
    )?.[1];
    expect(commit).toHaveLength(40);
    expect(script).toContain(`Commit: ${commit}`);
    const body = selected().dockerfileBody;
    expect(body.indexOf('# haive-serena-mcp-context:')).toBeGreaterThan(
      body.indexOf('command -v uvx'),
    );
    expect(body.indexOf('# haive-serena-mcp-context:')).toBeLessThan(
      body.indexOf('RUN sh /tmp/haive-serena-mcp'),
    );
  });

  it('changes the composed digest when a Serena context file changes, without a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'serena-context-'));
    const previous = process.env.SANDBOX_CORE_CONTEXT;
    try {
      await cp(fileURLToPath(new URL('../sandbox-image/', import.meta.url)), dir, {
        recursive: true,
      });
      process.env.SANDBOX_CORE_CONTEXT = dir;
      const first = selected();
      await writeFile(join(dir, 'serena-context.json'), '{"prompt":"updated"}');
      const edited = selected();
      expect(edited.tag).not.toBe(first.tag);
      expect(edited.dockerfileBody).not.toBe(first.dockerfileBody);
      expect(selected('claude-code')).toEqual(
        composeSandboxImage({ ...input, provider: { ...input.provider, name: 'claude-code' } }),
      );
    } finally {
      if (previous === undefined) delete process.env.SANDBOX_CORE_CONTEXT;
      else process.env.SANDBOX_CORE_CONTEXT = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips before any install work on non-glibc bases, saying so in the image', async () => {
    const result = await runInstaller(null);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Serena MCP SKIPPED: glibc base required');
    expect(result.stdout).toBe('');
    expect(result.marker).toContain('glibc base required');
    expect(selected().dockerfileBody).toContain('LABEL haive.serena-mcp.libc="glibc"');
    expect(selected().dockerfileBody).toContain('if getconf GNU_LIBC_VERSION >/dev/null 2>&1 &&');
  });

  it.each(['glibc 2.27', 'glibc 2.17', 'glibc 2.9'])(
    'skips a glibc older than the locked wheels need (%s), instead of failing the image build',
    async (release) => {
      const version = release.split(' ')[1]!;
      const result = await runInstaller(release);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Serena MCP SKIPPED:');
      expect(result.stderr).toContain(`glibc ${version} is older than the 2.28`);
      expect(result.marker).toContain(`glibc ${version} is older than the 2.28`);
    },
  );

  it.each(['glibc 2.28', 'glibc 2.36', 'glibc 2.39', 'glibc 3.0'])(
    'goes on to install on %s',
    async (release) => {
      const result = await runInstaller(release);
      expect(result.stderr).not.toContain('SKIPPED');
      expect(result.stderr).toContain('curl is required to bake the Serena MCP server');
      expect(result.status).toBe(1);
      expect(result.marker).toBeNull();
    },
  );

  it('follows a launcher edit in the composed tag only, not in the core identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'serena-launch-'));
    const previous = process.env.SANDBOX_CORE_CONTEXT;
    try {
      await cp(fileURLToPath(new URL('../sandbox-image/', import.meta.url)), dir, {
        recursive: true,
      });
      process.env.SANDBOX_CORE_CONTEXT = dir;
      const first = selected();
      const identity = sandboxCoreIdentity();
      await appendFile(join(dir, 'serena-launch.sh'), '# edited\n');
      expect(selected().tag).not.toBe(first.tag);
      expect(sandboxCoreIdentity()).toBe(identity);
      await appendFile(join(dir, 'restore-claude.sh'), '# edited\n');
      expect(sandboxCoreIdentity()).not.toBe(identity);
    } finally {
      if (previous === undefined) delete process.env.SANDBOX_CORE_CONTEXT;
      else process.env.SANDBOX_CORE_CONTEXT = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe or unknown selected tokens before rendering a bridge layer', () => {
    expect(() => selected('codex', ['typescript\nRUN injected'])).toThrow(
      /unsupported selected LSP server/i,
    );
  });
});
