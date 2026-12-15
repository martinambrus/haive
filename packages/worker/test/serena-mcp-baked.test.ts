import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { composeSandboxImage, type ComposeInput } from '../src/sandbox/image-composer.js';
import baseline from './fixtures/pre-serena-outputs.json' with { type: 'json' };
import { buildLspLayer } from '../src/sandbox/lsp-layer.js';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const imageFile = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../sandbox-image/${name}`, import.meta.url)), 'utf8');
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

  it('emits a version label, digest, isolated interpreter and managed TypeScript tree', () => {
    expect(selected().requiresSerenaMcpContext).toBe(true);
    expect(composeSandboxImage(input).requiresSerenaMcpContext).toBeUndefined();
    const body = selected().dockerfileBody;
    expect(body).toContain('LABEL haive.serena-mcp="2.1.0"');
    expect(body).toMatch(/# haive-serena-mcp-context: sha256:[a-f0-9]{64}/);
    const script = imageFile('install-serena-mcp.sh');
    expect(script).toContain('3.13.15');
    expect(script).toContain('npm ci --prefix "$ts_tree" --ignore-scripts');
    const lock = JSON.parse(imageFile('serena-typescript-package-lock.json'));
    expect(lock.packages['node_modules/typescript'].version).toBe('5.7.3');
    expect(lock.packages['node_modules/typescript-language-server'].version).toBe('4.3.3');
    for (const [name, entry] of Object.entries(lock.packages))
      if (name) expect((entry as { integrity: string }).integrity).toMatch(/^sha512-/);
    expect(selected().dockerfileBody).toContain(
      '--ignore-scripts --no-audit --no-fund intelephense@1.18.5',
    );
    expect(selected().dockerfileBody).toContain('trap');
    expect(script).toContain('TypeScriptLanguageServer/ts-lsp-5.7.3-4.3.3');
    expect(script).toContain('LICENSE');
    expect(script).toContain('https://github.com/oraios/serena');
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
    expect(config.ls_specific_settings.typescript).toMatchObject({
      typescript_version: '5.7.3',
      typescript_language_server_version: '4.3.3',
    });
    expect(config.ls_specific_settings.php.ls_path).toBe('/usr/local/bin/intelephense');
    expect(project.read_only).toBe(true);
    expect(project.initial_prompt).toBe('');
    expect(project.excluded_tools).toEqual(config.excluded_tools);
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
    const { SERENA_MCP_ROOT } = await import('../src/sandbox/serena-mcp-pin.js');
    const ts = parse(imageFile('serena-config.json')).ls_specific_settings.typescript;
    const tree = `language_servers/static/TypeScriptLanguageServer/ts-lsp-${ts.typescript_version}-${ts.typescript_language_server_version}`;
    expect(ts.ls_path).toBe(
      `${SERENA_MCP_ROOT}/${tree}/node_modules/.bin/typescript-language-server`,
    );
    const script = imageFile('install-serena-mcp.sh');
    expect(script).toContain(`ts_tree="$root/${tree}"`);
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

  it('skips before any install work on non-glibc bases, with a named diagnostic', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'serena-musl-'));
    try {
      await writeFile(join(dir, 'getconf'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const script = fileURLToPath(
        new URL('../sandbox-image/install-serena-mcp.sh', import.meta.url),
      );
      const result = spawnSync('/bin/sh', [script], { env: { PATH: dir }, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Serena MCP SKIPPED: glibc base required');
      expect(result.stdout).toBe('');
      expect(selected().dockerfileBody).toContain('LABEL haive.serena-mcp.libc="glibc"');
      expect(selected().dockerfileBody).toContain('if getconf GNU_LIBC_VERSION >/dev/null 2>&1 &&');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe or unknown selected tokens before rendering a bridge layer', () => {
    expect(() => selected('codex', ['typescript\nRUN injected'])).toThrow(
      /unsupported selected LSP server/i,
    );
  });
});
