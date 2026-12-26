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
const antigravity = new AntigravityAdapter();
const unsupported = [new GeminiAdapter(), new AmpAdapter()];
beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

describe('auto-compact adapter contract', () => {
  for (const adapter of [
    ...family,
    new CodexAdapter(),
    new GrokAdapter(),
    antigravity,
    ...unsupported,
  ]) {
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

describe('a stored token window outside the API range is not emitted', () => {
  const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
  const outside = [0, 50, -1, 99_999, 10_000_001, 150_000.5];
  for (const adapter of family) {
    it.each(outside)(`${adapter.providerName} drops %s from the run and the terminal`, (value) => {
      const p = provider({ autoCompactWindow: value });
      const spec = adapter.buildCliInvocation(p, 'hello', {});
      expect(spec.env).not.toHaveProperty(ENV);
      expect(adapter.buildShellEnv(p, {})).not.toHaveProperty(ENV);
      expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactWindow');
    });
    it.each([100_000, 10_000_000])(`${adapter.providerName} emits the bound %s`, (value) => {
      const p = provider({ autoCompactWindow: value });
      expect(adapter.buildCliInvocation(p, 'hello', {}).env[ENV]).toBe(String(value));
      expect(adapter.buildShellEnv(p, {})[ENV]).toBe(String(value));
    });
    it(`${adapter.providerName} still passes a raw env entry outside the range`, () => {
      const p = provider({ autoCompactWindow: 800000, envVars: { [ENV]: '50' } });
      expect(adapter.buildCliInvocation(p, 'hello', {}).env[ENV]).toBe('50');
    });
  }
  for (const steeringMode of [false, true]) {
    it.each(outside)(`codex drops %s from the argv (steer=${steeringMode})`, (value) => {
      const spec = new CodexAdapter().buildCliInvocation(
        provider({ autoCompactWindow: value }),
        'hello',
        { steeringMode },
      );
      const fallback = steeringMode ? codexExecFallbackSpec(spec)!.args : [];
      expect([...spec.args, ...fallback].join(' ')).not.toContain(KEY);
      expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactWindow');
    });
    it.each([100_000, 10_000_000])(`codex emits the bound %s (steer=${steeringMode})`, (value) => {
      const spec = new CodexAdapter().buildCliInvocation(
        provider({ autoCompactWindow: value }),
        'hello',
        { steeringMode },
      );
      expect(spec.args).toEqual(expect.arrayContaining(['-c', `${KEY}=${value}`]));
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
  it.each([...unsupported, antigravity])(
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

const GROK_ENV = 'GROK_AUTO_COMPACT_THRESHOLD_PERCENT';
describe('grok percentage contract', () => {
  const adapter = new GrokAdapter();
  const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
  it('emits percentage only, including shell, with raw env precedence', () => {
    expect(adapter.autoCompactWindow).toEqual({ kind: 'env-percent', name: GROK_ENV });
    for (const value of [1, 100]) {
      const p = provider({ autoCompactPercent: value, autoCompactWindow: 800000 });
      const spec = adapter.buildCliInvocation(p, 'hello', {});
      expect(spec.env[GROK_ENV]).toBe(String(value));
      expect(spec.env).not.toHaveProperty(ENV);
      expect(adapter.buildShellEnv(p, {})[GROK_ENV]).toBe(String(value));
      expect(withAutoCompactWindow(usage, spec)).toHaveProperty('autoCompactPercent', value);
    }
    expect(adapter.buildCliInvocation(provider(), 'hello', {}).env).not.toHaveProperty(GROK_ENV);
    expect(adapter.buildShellEnv(provider(), {})).not.toHaveProperty(GROK_ENV);
    const p = provider({ autoCompactPercent: 80, envVars: { [GROK_ENV]: '70' } });
    const spec = adapter.buildCliInvocation(p, 'hello', {});
    expect(spec.env[GROK_ENV]).toBe('70');
    expect(adapter.buildShellEnv(p, {})[GROK_ENV]).toBe('70');
    expect(withAutoCompactWindow(usage, spec)).toMatchObject({ autoCompactPercent: 70 });
    expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactWindow');
    expect(withAutoCompactWindow(null, spec)).toBeNull();
    const { autoCompactLever: _lever, ...oldSpec } = spec;
    expect(withAutoCompactWindow(usage, oldSpec)).not.toHaveProperty('autoCompactPercent');
    for (const raw of [
      '0',
      '-1',
      '101',
      '80.5',
      '80%',
      '80k',
      '',
      ' 80 ',
      '1e2',
      'NaN',
      '80\n',
      '80\r\n',
    ]) {
      const overridden = adapter.buildCliInvocation(
        provider({ autoCompactPercent: 80, envVars: { [GROK_ENV]: raw } }),
        'hello',
        {},
      );
      expect(overridden.env[GROK_ENV]).toBe(raw);
      expect(withAutoCompactWindow(usage, overridden)).not.toHaveProperty('autoCompactPercent');
    }
  });
  it.each([0, 101, -1])('does not emit an out-of-range stored percent %s', (value) => {
    const p = provider({ autoCompactPercent: value });
    const spec = adapter.buildCliInvocation(p, 'hello', {});
    expect(spec.env).not.toHaveProperty(GROK_ENV);
    expect(adapter.buildShellEnv(p, {})).not.toHaveProperty(GROK_ENV);
    expect(withAutoCompactWindow(usage, spec)).not.toHaveProperty('autoCompactPercent');
  });
  it.each([0, 1])('records effective percent on execution exit %s', async (exitCode) => {
    const stream =
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: 'ok',
        usage: { input_tokens: 10, output_tokens: 1 },
      }) + '\n';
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
    const result = await executeCliSpec(
      adapter.buildCliInvocation(
        provider({ autoCompactPercent: 80, envVars: { [GROK_ENV]: '70' } }),
        'hello',
        {},
      ),
      defaultDeps,
      60000,
    );
    expect(result.tokenUsage).toHaveProperty('autoCompactPercent', 70);
    expect(result.tokenUsage).not.toHaveProperty('autoCompactWindow');
  });
});

const AGY_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

describe('Antigravity auto-compact window', () => {
  it.each([
    { cliArgs: ['--model claude-sonnet'], value: 700000, expected: '200000' },
    { cliArgs: ['--model=claude-sonnet'], value: 175123, expected: '175123' },
    { cliArgs: ['--model', 'gemini', '-model=claude-sonnet'], value: 700000, expected: '200000' },
    { cliArgs: ['--model', 'unlisted'], value: 2000000, expected: '1048576' },
    { cliArgs: null, value: 2000000, expected: '1048576' },
    { cliArgs: null, value: null, expected: undefined },
    { cliArgs: null, value: 10000001, expected: undefined },
  ])(
    'passes $expected for $cliArgs and $value in runs and terminals',
    ({ cliArgs, value, expected }) => {
      const row = provider({ cliArgs, model: 'claude-sonnet', autoCompactWindow: value });
      expect(antigravity.buildCliInvocation(row, 'hello', {}).env[AGY_ENV]).toBe(expected);
      expect(antigravity.buildShellEnv(row, {})[AGY_ENV]).toBe(expected);
    },
  );

  it('caps at the policy model passed to the run', () => {
    const spec = antigravity.buildCliInvocation(
      provider({ model: 'gemini', cliArgs: ['--model', 'gemini'], autoCompactWindow: 700000 }),
      'hello',
      {
        transportPolicy: {
          model: 'claude-sonnet',
          effort: null,
          nativeWebDenied: false,
          toolsOff: false,
          mcp: 'inherit',
        },
      },
    );
    expect(spec.env[AGY_ENV]).toBe('200000');
  });

  it.each(['0.5M', '80%', ''])('preserves a hand-written override verbatim (%s)', (raw) => {
    const row = provider({
      cliArgs: ['--model', 'claude-sonnet'],
      autoCompactWindow: 700000,
      envVars: { [AGY_ENV]: raw },
    });
    expect(antigravity.buildCliInvocation(row, 'hello', {}).env[AGY_ENV]).toBe(raw);
    expect(antigravity.buildShellEnv(row, {})[AGY_ENV]).toBe(raw);
  });
});

describe('Antigravity usage', () => {
  const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
  it('records the capped token count from the final env', () => {
    const spec = antigravity.buildCliInvocation(
      provider({ cliArgs: ['--model', 'claude-sonnet'], autoCompactWindow: 700000 }),
      'hello',
      {},
    );
    expect(withAutoCompactWindow(usage, spec)?.autoCompactWindow).toBe(200000);
    expect(withAutoCompactWindow(null, spec)).toBeNull();
    spec.env[AGY_ENV] = '50K';
    expect(withAutoCompactWindow(usage, spec)?.autoCompactWindow).toBe(50000);
    spec.env[AGY_ENV] = '80%';
    expect(withAutoCompactWindow(usage, spec)).toEqual(usage);
  });
});
