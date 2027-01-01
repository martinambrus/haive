import { describe, expect, it } from 'vitest';
import { CLI_PROVIDER_LIST } from '@haive/shared';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import type {
  CliProviderRecord,
  InvokeOpts,
  LspLanguage,
  SubAgentSpec,
} from '../src/cli-adapters/types.js';

type ProviderOverrides = Partial<CliProviderRecord> & Pick<CliProviderRecord, 'id' | 'name'>;

function makeProvider(overrides: ProviderOverrides): CliProviderRecord {
  const now = new Date();
  return {
    id: overrides.id,
    userId: overrides.userId ?? 'user-1',
    name: overrides.name,
    label: overrides.label ?? `${overrides.name} label`,
    executablePath: overrides.executablePath ?? null,
    wrapperPath: overrides.wrapperPath ?? null,
    envVars: overrides.envVars ?? null,
    cliArgs: overrides.cliArgs ?? null,
    model: overrides.model ?? null,
    supportsSubagents: overrides.supportsSubagents ?? false,
    authMode: overrides.authMode ?? 'subscription',
    enabled: overrides.enabled ?? true,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  } as CliProviderRecord;
}

const opts: InvokeOpts = { cwd: '/work/repo' };

describe('LSP capability matrix', () => {
  it('keeps shared UI metadata and runtime adapters in lockstep', () => {
    for (const metadata of CLI_PROVIDER_LIST) {
      if (metadata.name === 'muse-code') {
        expect(cliAdapterRegistry.has(metadata.name)).toBe(false);
        expect(metadata.supportsLsp).toBe(false);
        expect(metadata.supportsSubagents).toBe(false);
        continue;
      }
      const adapter = cliAdapterRegistry.get(metadata.name);
      expect(adapter.supportsLsp, metadata.name).toBe(metadata.supportsLsp);
      // The dispatcher reads the adapter; the settings badge reads the catalog.
      // codex, gemini and amp each drifted here — the catalog advertised native
      // sub-agents that the adapter refuses, so the emulator emitted a
      // sequential script while the UI promised parallel agents.
      expect(adapter.supportsSubagents, metadata.name).toBe(metadata.supportsSubagents);
      // Onboarding writes the rules files from the adapter; the api's upgrade status reads the
      // catalog to say which ones are missing.
      expect(adapter.rulesFile, metadata.name).toBe(metadata.rulesFile);
      expect(adapter.rulesFileMode, metadata.name).toBe(metadata.rulesFileMode);
    }
  });

  it('supports the Claude plugin family and fails closed for every other CLI', () => {
    expect(
      CLI_PROVIDER_LIST.filter((provider) => provider.supportsLsp).map((provider) => provider.name),
    ).toEqual(['claude-code', 'zai', 'ollama', 'muse', 'grok', 'openrouter']);
    expect(
      CLI_PROVIDER_LIST.filter((provider) => !provider.supportsLsp).map(
        (provider) => provider.name,
      ),
    ).toEqual(['muse-code', 'codex', 'gemini', 'amp', 'antigravity']);
  });
});

describe('zai adapter', () => {
  const adapter = cliAdapterRegistry.get('zai');
  const provider = makeProvider({ id: 'p-zai', name: 'zai' });

  it('declares the claude CLI executable and api-key auth via CLI binary', () => {
    expect(adapter.providerName).toBe('zai');
    expect(adapter.defaultExecutable).toBe('claude');
    expect(adapter.supportsSubagents).toBe(true);
    expect(adapter.supportsCliAuth).toBe(true);
    expect(adapter.defaultAuthMode).toBe('api_key');
    expect(adapter.apiKeyEnvName).toBe('ANTHROPIC_AUTH_TOKEN');
  });

  it('appends --output-format stream-json --verbose to CLI invocations', () => {
    const spec = adapter.buildCliInvocation(provider, 'hello', opts);
    expect(spec.command).toBe('claude');
    expect(spec.args).toEqual([
      '--dangerously-skip-permissions',
      '-p',
      'hello',
      '--output-format',
      'stream-json',
      '--verbose',
    ]);
  });

  it('rewrites Z_AI_* env vars into ANTHROPIC_*/CLAUDE_MODEL aliases', () => {
    const zProvider = makeProvider({
      id: 'p-zai-env',
      name: 'zai',
      envVars: {
        Z_AI_API_URL: 'https://api.zai.com/v1',
        Z_AI_API_KEY: 'secret-token',
        Z_AI_MODEL: 'glm-4.6',
      },
    });
    const spec = adapter.buildCliInvocation(zProvider, 'hello', opts);
    expect(spec.env.Z_AI_API_URL).toBe('https://api.zai.com/v1');
    expect(spec.env.ANTHROPIC_BASE_URL).toBe('https://api.zai.com/v1');
    expect(spec.env.Z_AI_API_KEY).toBe('secret-token');
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe('secret-token');
    expect(spec.env.ANTHROPIC_API_KEY).toBe('secret-token');
    expect(spec.env.Z_AI_MODEL).toBe('glm-4.6');
    expect(spec.env.CLAUDE_MODEL).toBe('glm-4.6');
  });

  it('defaults ANTHROPIC_BASE_URL to the canonical zai endpoint when unset', () => {
    const zProvider = makeProvider({
      id: 'p-zai-bare',
      name: 'zai',
      envVars: { Z_AI_API_KEY: 'only-token' },
    });
    const spec = adapter.buildCliInvocation(zProvider, 'hello', opts);
    expect(spec.env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe('only-token');
    expect(spec.env.ANTHROPIC_API_KEY).toBe('only-token');
  });

  it('promotes a bare ANTHROPIC_API_KEY into ANTHROPIC_AUTH_TOKEN for the claude binary', () => {
    const zProvider = makeProvider({
      id: 'p-zai-direct',
      name: 'zai',
      envVars: { ANTHROPIC_API_KEY: 'direct-key' },
    });
    const spec = adapter.buildCliInvocation(zProvider, 'hello', opts);
    expect(spec.env.ANTHROPIC_API_KEY).toBe('direct-key');
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe('direct-key');
    expect(spec.env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
  });

  it('builds a native sub-agent invocation that mirrors claude-code', () => {
    const spec: SubAgentSpec = {
      subAgents: [
        { name: 'scanner', prompt: 'Find files', outputKey: 'files' },
        { name: 'labeler', prompt: 'Label them', outputKey: 'labels' },
      ],
      synthesisPrompt: 'Summarize findings',
    };
    const inv = adapter.buildSubAgentInvocation!(provider, spec, opts);
    expect(inv.mode).toBe('native');
    expect(inv.steps.map((s) => s.id)).toEqual(['scanner', 'labeler']);
    expect(inv.steps.map((s) => s.collectInto)).toEqual(['files', 'labels']);
    expect(inv.steps[0]?.prompt).toBe('Find files');
    expect(inv.steps.every((s) => s.expectJsonOutput)).toBe(true);
    expect(inv.synthesis.id).toBe('synthesis');
    expect(inv.synthesis.prompt).toBe('Summarize findings');
    expect(inv.synthesis.expectJsonOutput).toBe(true);
  });
});

describe('antigravity adapter', () => {
  const adapter = cliAdapterRegistry.get('antigravity');
  const provider = makeProvider({ id: 'p-agy', name: 'antigravity' });

  it('declares the agy binary, subscription auth (no api key), and native AGENTS.md rules', () => {
    expect(adapter.providerName).toBe('antigravity');
    expect(adapter.defaultExecutable).toBe('agy');
    expect(adapter.supportsSubagents).toBe(true);
    expect(adapter.supportsCliAuth).toBe(true);
    expect(adapter.defaultAuthMode).toBe('subscription');
    expect(adapter.apiKeyEnvName).toBeNull();
    expect(adapter.rulesFile).toBe('AGENTS.md');
    expect(adapter.rulesFileMode).toBe('native');
  });

  it('builds a non-interactive agy stream-json invocation with the prompt on stdin', () => {
    const spec = adapter.buildCliInvocation(provider, 'hello', opts);
    expect(spec.command).toBe('agy');
    expect(spec.args).toEqual([
      '--dangerously-skip-permissions',
      '--log-file',
      '/haive/agy-log/agy.log',
      '--print-timeout',
      '24h',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ]);
    // The prompt is no longer an argument at all, so it cannot hit MAX_ARG_STRLEN.
    expect(spec.args).not.toContain('hello');
    expect(spec.stdinPrompt).toContain('"content":"hello"');
    // captureFile drives the runner's writable log mount + readback — agy reports
    // provider-fatal errors (quota/auth/5xx) ONLY to its log while exiting 0.
    expect(spec.captureFile).toEqual({ containerDir: '/haive/agy-log', fileName: 'agy.log' });
  });
});

describe('adapter outputFormat declarations', () => {
  const cases: [name: string, expected: string | undefined][] = [
    ['claude-code', 'claude-stream-json'],
    ['zai', 'claude-stream-json'],
    ['muse', 'claude-stream-json'],
    // grok is NOT a claude binary — it reuses the parser because its
    // `--output-format streaming-messages-json` emits the Anthropic Messages wire format.
    ['grok', 'claude-stream-json'],
    ['amp', 'claude-stream-json'],
    ['codex', 'codex-jsonl'],
    ['gemini', 'gemini-json'],
    ['antigravity', 'antigravity-stream-json'],
  ];
  for (const [name, expected] of cases) {
    it(`${name} declares outputFormat ${expected ?? '(none)'}`, () => {
      const adapter = cliAdapterRegistry.get(name as never);
      const provider = makeProvider({ id: `p-${name}`, name: name as never });
      const spec = adapter.buildCliInvocation(provider, 'hello', opts);
      expect(spec.outputFormat).toBe(expected);
    });
  }

  it('codex places --json immediately after the exec subcommand', () => {
    const adapter = cliAdapterRegistry.get('codex');
    const provider = makeProvider({ id: 'p-codex', name: 'codex' });
    const spec = adapter.buildCliInvocation(provider, 'hello', opts);
    const execIdx = spec.args.indexOf('exec');
    expect(execIdx).toBeGreaterThanOrEqual(0);
    expect(spec.args[execIdx + 1]).toBe('--json');
    expect(spec.args[spec.args.length - 1]).toBe('hello');
  });

  it('codex turns its multi-agent feature off (no autonomous subagent fan-out)', () => {
    const adapter = cliAdapterRegistry.get('codex');
    const provider = makeProvider({ id: 'p-codex', name: 'codex' });
    const spec = adapter.buildCliInvocation(provider, 'hello', opts);
    const i = spec.args.indexOf('features.multi_agent_v2=false');
    expect(i).toBeGreaterThan(0);
    expect(spec.args[i - 1]).toBe('-c');
    // `--disable` refuses a feature name the binary does not know; a rename would break every run.
    expect(spec.args).not.toContain('--disable');
  });

  it('codex passes a configured model through --model, and omits it when unset', () => {
    const adapter = cliAdapterRegistry.get('codex');
    const withModel = adapter.buildCliInvocation(
      makeProvider({ id: 'p-codex', name: 'codex', model: 'gpt-5.6-sol' }),
      'hello',
      opts,
    );
    const i = withModel.args.indexOf('--model');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(withModel.args[i + 1]).toBe('gpt-5.6-sol');

    // Unset must emit nothing so the CLI keeps its own configured model —
    // the same contract as the effort override.
    const withoutModel = adapter.buildCliInvocation(
      makeProvider({ id: 'p-codex', name: 'codex' }),
      'hello',
      opts,
    );
    expect(withoutModel.args).not.toContain('--model');
  });

  it('gemini requests JSON output mode with every tool pre-approved', () => {
    const adapter = cliAdapterRegistry.get('gemini');
    const provider = makeProvider({ id: 'p-gemini', name: 'gemini' });
    const spec = adapter.buildCliInvocation(provider, 'hello', opts);
    expect(spec.args).toEqual(['-p', 'hello', '--output-format', 'json', '--yolo']);
  });
});

// The Piebald-AI/claude-code-lsps marketplace has no intelephense plugin (only
// phpactor, whose binary Haive never installs). PHP LSP is intelephense via the
// local drupal-php-lsp plugin, so PHP must NOT resolve to the marketplace
// phpactor plugin in any claude-family adapter. These lock that in.
// grok is included even though it is not a claude binary: it reads the Claude plugin format
// and installs from the same marketplace with the same `<name>@<marketplace-id>` syntax
// (verified against grok 1.0.3), so the same PHP rule has to hold for it.
describe('LSP plugin install (php uses local intelephense, not marketplace phpactor)', () => {
  for (const name of ['claude-code', 'zai', 'ollama', 'muse', 'grok', 'openrouter'] as const) {
    const adapter = cliAdapterRegistry.get(name);
    const provider = makeProvider({ id: `p-${name}`, name });
    const drupalLspPath = `/work/repo/.claude/plugins/drupal-php-lsp`;
    const flatArgs = (langs: LspLanguage[], withDrupal = true): string =>
      adapter.buildPluginInstallCommands!(
        provider,
        withDrupal
          ? { repoRoot: '/work/repo', lspLanguages: langs, drupalLspPath }
          : { repoRoot: '/work/repo', lspLanguages: langs },
      )
        .flatMap((c) => c.args)
        .join(' ');

    // The claude family qualifies a LOCAL marketplace with the `name` inside
    // `.claude-plugin/marketplace.json`; grok qualifies it with the FOLDER BASENAME it was
    // added from. Installing with the other one fails outright ("Unknown marketplace"),
    // so the two must stay distinct here.
    const localQualifier = name === 'grok' ? 'drupal-php-lsp' : 'drupal-lsp-marketplace';

    for (const lang of ['php', 'php-extended'] as const) {
      it(`${name}: ${lang} installs drupal-php-lsp and never phpactor`, () => {
        const flat = flatArgs([lang]);
        expect(flat).not.toContain('phpactor');
        expect(flat).toContain(`drupal-php-lsp@${localQualifier}`);
      });
    }

    for (const [language, plugin] of [
      ['typescript', 'vtsls'],
      ['python', 'pyright'],
      ['go', 'gopls'],
      ['rust', 'rust-analyzer'],
      ['java', 'jdtls'],
    ] as const) {
      it(`${name}: ${language} installs the ${plugin} marketplace plugin`, () => {
        const flat = flatArgs([language], false);
        expect(flat).toContain(`${plugin}@claude-code-lsps`);
        expect(flat).not.toContain('phpactor');
      });
    }

    // grok keeps a plugin's hooks and MCP servers INACTIVE until it is trusted, so an
    // install without --trust succeeds and then silently does nothing. No claude-family
    // adapter has that gate, which is why this is asserted per-adapter rather than globally.
    it(`${name}: ${name === 'grok' ? 'trusts' : 'does not pass --trust for'} installed plugins`, () => {
      const flat = flatArgs(['typescript']);
      expect(flat.includes('--trust')).toBe(name === 'grok');
    });
  }

  // Guards the DERIVATION, not today's value: with the qualifier hardcoded, moving or
  // renaming the plugin directory produces an install that grok rejects at runtime while
  // every assertion above still passes (the fixture path ends in `drupal-php-lsp`).
  it('grok derives the local marketplace qualifier from the plugin directory', () => {
    const flat = cliAdapterRegistry.get('grok').buildPluginInstallCommands!(
      makeProvider({ id: 'p-grok', name: 'grok' }),
      {
        repoRoot: '/work/repo',
        lspLanguages: ['php'],
        drupalLspPath: '/work/repo/.grok/plugins/renamed-lsp-dir',
      },
    )
      .flatMap((c) => c.args)
      .join(' ');
    expect(flat).toContain('drupal-php-lsp@renamed-lsp-dir');
  });
});

describe('plugin install commands declare the hosts they fetch from', () => {
  const MARKETPLACE_REF = 'Piebald-AI/claude-code-lsps';
  for (const name of ['claude-code', 'zai', 'ollama', 'muse', 'openrouter', 'grok'] as const) {
    it(`${name}: the GitHub marketplace add declares hosts, the other commands none`, () => {
      const cmds = cliAdapterRegistry.get(name).buildPluginInstallCommands!(
        makeProvider({ id: `p-${name}`, name }),
        {
          repoRoot: '/work/repo',
          lspLanguages: ['typescript'],
          drupalLspPath: '/work/repo/.claude/plugins/drupal-php-lsp',
        },
      );
      const add = cmds.find((c) => c.args.includes(MARKETPLACE_REF));
      expect(add?.egressDomains).toContain('github.com');
      for (const c of cmds.filter((x) => x !== add)) {
        expect(c.egressDomains ?? []).toEqual([]);
      }
    });
  }
});
