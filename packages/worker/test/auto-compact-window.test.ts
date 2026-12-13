import { withAutoCompactWindow } from '../src/cli-adapters/auto-compact-usage.js';
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { configService, CLI_PROVIDER_CATALOG } from '@haive/shared';
import { ClaudeCodeAdapter } from '../src/cli-adapters/claude-code.js';
import { ZaiAdapter } from '../src/cli-adapters/zai.js';
import { OllamaAdapter } from '../src/cli-adapters/ollama.js';
import { MuseAdapter } from '../src/cli-adapters/muse.js';
import { OpenRouterAdapter } from '../src/cli-adapters/openrouter.js';
import { CodexAdapter, codexExecFallbackSpec } from '../src/cli-adapters/codex.js';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import { AmpAdapter } from '../src/cli-adapters/amp.js';
import { GrokAdapter } from '../src/cli-adapters/grok.js';
import { AntigravityAdapter } from '../src/cli-adapters/antigravity.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
const sandbox = vi.hoisted(() => vi.fn());
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<object>()),
  runInSandbox: sandbox,
}));
import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';

const ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const KEY = 'model_auto_compact_token_limit';
const provider = (over: Partial<CliProviderRecord> = {}): CliProviderRecord =>
  ({
    envVars: null,
    cliArgs: null,
    model: 'test-model',
    autoCompactWindow: null,
    ...over,
  }) as CliProviderRecord;
const family = [
  new ClaudeCodeAdapter(),
  new ZaiAdapter(),
  new OllamaAdapter(),
  new MuseAdapter(),
  new OpenRouterAdapter(),
];
const unsupported = [
  new GeminiAdapter(),
  new AmpAdapter(),
  new GrokAdapter(),
  new AntigravityAdapter(),
];
beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

describe('auto-compact adapter contract', () => {
  for (const adapter of [...family, new CodexAdapter(), ...unsupported]) {
    it(`${adapter.providerName} matches the API catalog capability`, () => {
      expect(adapter.autoCompactWindow).toEqual(
        CLI_PROVIDER_CATALOG[adapter.providerName].autoCompactWindow,
      );
      if (unsupported.includes(adapter as never)) expect(adapter.autoCompactWindow).toBeNull();
      else expect(adapter.autoCompactWindow).not.toBeNull();
    });
  }
  for (const adapter of family) {
    for (const steeringMode of [false, true]) {
      it(`${adapter.providerName} emits only the set value (steer=${steeringMode})`, () => {
        expect(
          adapter.buildCliInvocation(provider({ autoCompactWindow: 800000 }), 'hello', {
            steeringMode,
          }).env[ENV],
        ).toBe('800000');
        expect(
          adapter.buildCliInvocation(provider(), 'hello', { steeringMode }).env,
        ).not.toHaveProperty(ENV);
      });
      it(`${adapter.providerName} honors raw env (steer=${steeringMode})`, () => {
        expect(
          adapter.buildCliInvocation(
            provider({ autoCompactWindow: 800000, envVars: { [ENV]: '500k' } }),
            'hello',
            { steeringMode },
          ).env[ENV],
        ).toBe('500k');
      });
    }
    it(`${adapter.providerName} gives manual terminals the same value and raw precedence`, () => {
      expect(adapter.buildShellEnv(provider({ autoCompactWindow: 800000 }), {})[ENV]).toBe(
        '800000',
      );
      expect(adapter.buildShellEnv(provider(), {})).not.toHaveProperty(ENV);
      expect(
        adapter.buildShellEnv(
          provider({ autoCompactWindow: 800000, envVars: { [ENV]: '500000' } }),
          {},
        )[ENV],
      ).toBe('500000');
    });
  }
  for (const mode of ['exec', 'app-server', 'fallback'] as const) {
    const args = (p: CliProviderRecord) => {
      const spec = new CodexAdapter().buildCliInvocation(p, 'hello', {
        steeringMode: mode !== 'exec',
      });
      return mode === 'fallback' ? codexExecFallbackSpec(spec)!.args : spec.args;
    };
    it(`codex ${mode} emits a -c pair only for a set value`, () => {
      expect(args(provider({ autoCompactWindow: 800000 }))).toEqual(
        expect.arrayContaining(['-c', `${KEY}=800000`]),
      );
      expect(args(provider()).join(' ')).not.toContain(KEY);
    });
    it.each([
      ['-c', `${KEY}=500000`],
      [`-c ${KEY}=500000`],
      [`--config=${KEY}=500000`],
      [`-c${KEY}=500000`],
    ])(`codex ${mode} raw override wins: %j`, (...cliArgs) => {
      const result = args(provider({ autoCompactWindow: 800000, cliArgs }));
      expect(result.join(' ')).toContain(`${KEY}=500000`);
      expect(result.join(' ')).not.toContain(`${KEY}=800000`);
    });
  }
});

describe('exec-core records the window actually passed', () => {
  const stream = [
    {
      type: 'assistant',
      message: {
        id: 'm',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 300000, output_tokens: 1 },
      },
    },
    {
      type: 'result',
      subtype: 'success',
      result: 'ok',
      usage: { input_tokens: 300000, output_tokens: 1 },
    },
  ]
    .map((e) => JSON.stringify(e) + '\n')
    .join('');
  it.each([0, 1])('records effective raw env on exit %s', async (exitCode) => {
    sandbox.mockImplementationOnce(async (opts) => {
      opts.onStdoutChunk?.(stream);
      return {
        stdout: stream,
        stderr: '',
        exitCode,
        durationMs: 1,
        timedOut: false,
        resolvedCommand: 'cli',
        wrapperId: null,
      };
    });
    const spec = new ClaudeCodeAdapter().buildCliInvocation(
      provider({ autoCompactWindow: 800000, envVars: { [ENV]: '500000' } }),
      'hello',
      {},
    );
    const result = await executeCliSpec(spec, defaultDeps, 60000);
    expect(result.tokenUsage?.autoCompactWindow).toBe(500000);
  });
  it('leaves default usage unstamped', async () => {
    sandbox.mockImplementationOnce(async (opts) => {
      opts.onStdoutChunk?.(stream);
      return {
        stdout: stream,
        stderr: '',
        exitCode: 0,
        durationMs: 1,
        timedOut: false,
        resolvedCommand: 'cli',
        wrapperId: null,
      };
    });
    const result = await executeCliSpec(
      new ClaudeCodeAdapter().buildCliInvocation(provider(), 'hello', {}),
      defaultDeps,
      60000,
    );
    expect(result.tokenUsage).not.toHaveProperty('autoCompactWindow');
  });
});

describe('recording respects the adapter lever', () => {
  it.each(unsupported)(
    '$providerName does not claim a Claude env setting it cannot apply',
    (adapter) => {
      const spec = adapter.buildCliInvocation(
        provider({ envVars: { [ENV]: '500000' } }),
        'hello',
        {},
      );
      expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactWindow');
    },
  );
  const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
  it.each(['exec', 'app-server', 'fallback'])(
    'records the final codex %s config argument',
    (mode) => {
      const built = new CodexAdapter().buildCliInvocation(
        provider({
          autoCompactWindow: 800000,
          cliArgs: ['-c model_auto_compact_token_limit=500000'],
        }),
        'hello',
        { steeringMode: mode !== 'exec' },
      );
      const spec = mode === 'fallback' ? codexExecFallbackSpec(built)! : built;
      expect(withAutoCompactWindow(usage, spec)?.autoCompactWindow).toBe(500000);
    },
  );
  it.each(['500k', '0.5m'])('records Claude suffix notation %s', (raw) => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(
      provider({ envVars: { [ENV]: raw } }),
      'hello',
      {},
    );
    expect(withAutoCompactWindow(usage, spec)?.autoCompactWindow).toBe(500000);
  });
  it.each(['auto', '', 'bad', '500', 'NaN'])('does not guess a malformed raw setting %s', (raw) => {
    const spec = new ClaudeCodeAdapter().buildCliInvocation(
      provider({ autoCompactWindow: 800000, envVars: { [ENV]: raw } }),
      'hello',
      {},
    );
    expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactWindow');
  });
});

it('records a positive Codex raw threshold below the structured-field floor', () => {
  const spec = new CodexAdapter().buildCliInvocation(
    provider({ autoCompactWindow: 800000, cliArgs: ['-c model_auto_compact_token_limit=50000'] }),
    'hello',
    {},
  );
  expect(
    withAutoCompactWindow({ inputTokens: 10, outputTokens: 1, totalTokens: 11 }, spec)
      ?.autoCompactWindow,
  ).toBe(50000);
});
