import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import { CodexAdapter, codexExecFallbackSpec } from '../src/cli-adapters/codex.js';
import { PROMPT_ARGV_LIMIT_BYTES } from '../src/cli-adapters/prompt-delivery.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const PLAN = 'docs/plans/message-threads-bandwidth.md';
const provider = (over: Partial<CliProviderRecord> = {}): CliProviderRecord =>
  ({
    wrapperPath: null,
    executablePath: null,
    cliArgs: null,
    envVars: null,
    effortLevel: null,
    model: null,
    ...over,
  }) as CliProviderRecord;

// Check the public builders' output, including split and joined flag values, rather than
// reaching into execBaseArgs or copying its implementation. Other config overrides (effort,
// bundled skills and multi-agent) remain valid; transport selection belongs to the binary.
function expectBinaryOwnedTransport(args: string[]): void {
  expect(args.join('\n'), `${PLAN}: Codex must not override its incremental transport`).not.toMatch(
    /responses_websockets|wire_api|transport|(?:supports|prefer)_websockets/i,
  );
}

describe('Claude Code binary-owned message threads', () => {
  for (const steeringMode of [false, true]) {
    describe(steeringMode ? 'steering delivery' : 'ordinary delivery', () => {
      it.each([null, {}])('adds no transport environment overrides with envVars=%j', (envVars) => {
        const { env } = new ClaudeCodeAdapter().buildCliInvocation(provider({ envVars }), 'do x', {
          steeringMode,
        });
        expect(env, `${PLAN}: a base URL override can disable message threads`).not.toHaveProperty(
          'ANTHROPIC_BASE_URL',
        );
        expect(env, `${PLAN}: experimental betas must remain binary-owned`).not.toHaveProperty(
          'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
        );
        expect(
          Object.keys(env).filter((key) => key.startsWith('CLAUDE_CODE_TETHER_')),
          `${PLAN}: volatile CLAUDE_CODE_TETHER_* settings belong only in provider envVars`,
        ).toEqual([]);
      });

      it.each(['0', '1'])('preserves operator envVars, including TETHER_LIVE=%s', (live) => {
        const envVars = {
          ANTHROPIC_BASE_URL: 'https://operator.example',
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
          CLAUDE_CODE_TETHER_LIVE: live,
          OPERATOR_SETTING: 'kept',
        };
        const { env } = new ClaudeCodeAdapter().buildCliInvocation(provider({ envVars }), 'do x', {
          steeringMode,
        });
        expect(env, `${PLAN}: explicit provider envVars must still pass through`).toMatchObject(
          envVars,
        );
      });
    });
  }

  it('keeps the measured egress allowlist unchanged', () => {
    expect(
      new ClaudeCodeAdapter().defaultEgressDomains,
      `${PLAN}: no extra egress host is needed`,
    ).toEqual(['api.anthropic.com']);
  });
});

describe('Codex binary-owned Responses WebSockets', () => {
  it.each([
    ['argv', 'do x'],
    ['stdin', 'x'.repeat(PROMPT_ARGV_LIMIT_BYTES + 1)],
  ])('keeps exec transport defaults with %s prompt delivery', (delivery, prompt) => {
    const spec = new CodexAdapter().buildCliInvocation(provider(), prompt!, {});
    expect(spec.outputFormat, PLAN).toBe('codex-jsonl');
    expect(spec.args[0], PLAN).toBe('exec');
    expect(spec.stdinPrompt, PLAN).toBe(delivery === 'stdin' ? prompt : undefined);
    expectBinaryOwnedTransport(spec.args);
  });

  it('keeps app-server transport defaults', () => {
    const spec = new CodexAdapter().buildCliInvocation(provider(), 'do x', { steeringMode: true });
    expect(spec.outputFormat, PLAN).toBe('codex-app-server');
    expect(spec.args[0], PLAN).toBe('app-server');
    expectBinaryOwnedTransport(spec.args);
  });

  it('keeps transport defaults in the app-server exec fallback', () => {
    const spec = new CodexAdapter().buildCliInvocation(provider(), 'do x', { steeringMode: true });
    const fallback = codexExecFallbackSpec(spec);
    expect(fallback, PLAN).not.toBeNull();
    expect(fallback!.args[0], PLAN).toBe('exec');
    expectBinaryOwnedTransport(fallback!.args);
  });

  it('keeps the measured egress allowlist unchanged', () => {
    expect(
      new CodexAdapter().defaultEgressDomains,
      `${PLAN}: no extra egress host is needed`,
    ).toEqual(['api.openai.com', 'chatgpt.com']);
  });
});

// codex reads neither OPENAI_API_KEY nor OPENAI_BASE_URL, so a gateway key row names a provider of
// its own. Measured on the binary: see docs/architecture/cli-adapters.md.
describe('a codex key row with a gateway', () => {
  const url = 'https://gateway.example/v1';
  const keyRow = (over: Partial<CliProviderRecord> = {}) =>
    provider({ authMode: 'api_key', envVars: { OPENAI_BASE_URL: url }, ...over });
  const settings = (args: string[]) => args.filter((_, i) => args[i - 1] === '-c');
  const routed = [
    'model_provider="haive_gateway"',
    'model_providers.haive_gateway.name="Haive gateway"',
    `model_providers.haive_gateway.base_url="${url}"`,
    'model_providers.haive_gateway.env_key="OPENAI_API_KEY"',
    'model_providers.haive_gateway.requires_openai_auth=false',
  ];
  /** Every argv a run of the row can take: exec, the app-server and its exec fallback. */
  const argvs = (row: CliProviderRecord) => {
    const adapter = new CodexAdapter();
    const steered = adapter.buildCliInvocation(row, 'do x', { steeringMode: true });
    const fallback = codexExecFallbackSpec(steered)!;
    return [adapter.buildCliInvocation(row, 'do x', {}), steered, fallback];
  };

  it('sends the key to the gateway through every form of a run', () => {
    for (const spec of argvs(keyRow())) {
      expect(settings(spec.args)).toEqual(expect.arrayContaining(routed));
      // CODEX_API_KEY is read by `exec` alone, and would reach the vendor without this route.
      expect(spec.env).not.toHaveProperty('CODEX_API_KEY');
      expect(spec.args.join(' ')).not.toContain('openai_base_url');
    }
  });

  it.each([
    ['a row on the vendor address', { envVars: null }],
    ['a row with a blank address', { envVars: { OPENAI_BASE_URL: ' ' } }],
    ['a subscription row', { authMode: 'subscription' as const }],
    ['a row naming its own provider', { cliArgs: ['-c', 'model_provider="mine"'] }],
  ])('leaves %s alone', (_name, over) => {
    for (const spec of argvs(keyRow(over))) {
      expect(spec.args.join(' ')).not.toContain('haive_gateway');
    }
  });
});
