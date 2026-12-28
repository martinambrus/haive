import { afterEach, describe, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';

const sandbox = vi.hoisted(() => vi.fn());
const subscriber = vi.hoisted(() => ({
  on: vi.fn(),
  subscribe: vi.fn().mockResolvedValue(null),
  unsubscribe: vi.fn().mockResolvedValue(null),
  quit: vi.fn().mockResolvedValue(null),
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<object>()),
  runInSandbox: sandbox,
}));
vi.mock('../src/redis.js', () => ({
  getPatientRedis: () => ({ duplicate: () => subscriber }),
  getRedis: () => ({ del: vi.fn().mockResolvedValue(0) }),
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (original) => ({
  ...(await original<object>()),
  publishCliChunk: vi.fn().mockResolvedValue(null),
  wrapStreamCallback: (_id: unknown, _stream: unknown, callback: unknown) => callback,
}));
vi.mock('../src/queues/cli-exec/run-superseded.js', () => ({
  SUPERSEDED_RUN_ERROR: 'superseded',
  watchSupersededRun: () => ({
    signal: new AbortController().signal,
    poll: vi.fn().mockResolvedValue(false),
    stop: vi.fn(),
  }),
}));
import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import { AmpAdapter } from '../src/cli-adapters/amp.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import { createStreamJsonCollector } from '../src/queues/cli-exec/stream.js';
import { createSteerForwarder } from '../src/queues/cli-exec/steer-forwarder.js';

// Structural projection of 5e3b9eff: no message id and no result event.
const completed = {
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'Completed answer.' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 4,
      cache_creation_input_tokens: 46157,
      cache_read_input_tokens: 0,
      output_tokens: 34,
      max_tokens: 872000,
    },
  },
};
const line = (event: unknown) => JSON.stringify(event) + '\n';
const collector = (provider?: 'amp', onTurnEnd?: () => void) =>
  createStreamJsonCollector(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { provider, onTurnEnd },
  );

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Amp EOF completion', () => {
  it.each(['0.0.1788264042-g14606a', '0.0.1789200043-gdb3b35'])(
    'stamps the Amp collector protocol for both invocation modes on %s',
    (cliVersion) => {
      const provider = { cliVersion, cliArgs: [], envVars: {} } as unknown as CliProviderRecord;
      for (const steeringMode of [false, true]) {
        const spec = new AmpAdapter().buildCliInvocation(provider, 'hello', { steeringMode });
        expect(spec.streamJsonProvider).toBe('amp');
        expect(spec.args.includes('--stream-json-input')).toBe(steeringMode);
        expect(spec.steerable === true).toBe(steeringMode);
      }
    },
  );

  it('closes held stdin on completed end_turn before result; then reads the actual result', async () => {
    vi.useFakeTimers();
    const subscriber = {
      on: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(null),
      quit: vi.fn().mockResolvedValue(null),
    };
    const writable = { writable: true, end: vi.fn(), write: vi.fn() };
    const forwarder = createSteerForwarder({ subscriber: subscriber as never });
    forwarder.captureWritable(writable as never);
    const c = collector('amp', forwarder.onResult);
    c.onChunk(line(completed));
    expect(c.getResult()).toBeNull(); // end_turn does not invent a successful result
    expect(vi.getTimerCount()).toBe(1);
    await vi.runAllTimersAsync();
    expect(writable.end).toHaveBeenCalledTimes(1);
    c.onChunk(line({ type: 'result', subtype: 'success', result: 'Completed answer.' }));
    expect(c.getResult()).toBe('Completed answer.');
  });

  it.each(['0.0.1788264042-g14606a', '0.0.1789200043-gdb3b35'])(
    'exec-core terminates %s when result is withheld until EOF',
    async (cliVersion) => {
      vi.useFakeTimers();
      vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const end = vi.fn();
      sandbox.mockImplementationOnce(
        (spec) =>
          new Promise((resolve) => {
            let stdout = line(completed);
            end.mockImplementation(() => {
              const result = line({
                type: 'result',
                subtype: 'success',
                result: 'Completed answer.',
              });
              stdout += result;
              spec.onStdoutChunk(result);
              resolve({ exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false });
            });
            spec.onStdinWritable({ writable: true, end, write: vi.fn() });
            spec.onStdoutChunk(stdout);
            started();
          }),
      );
      const provider = { cliVersion, cliArgs: [], envVars: {} } as unknown as CliProviderRecord;
      const spec = new AmpAdapter().buildCliInvocation(provider, 'hello', { steeringMode: true });
      const running = executeCliSpec(
        spec,
        defaultDeps,
        1000,
        {},
        null,
        null,
        null,
        undefined,
        null,
        [],
        [],
        [],
        undefined,
        null,
        'amp-fixture',
      );
      await ready;
      expect(end).not.toHaveBeenCalled();
      const closeTimers = vi.getTimerCount();
      // Always release the fake process, including when proving the old implementation red.
      if (closeTimers === 0) end();
      else await vi.runAllTimersAsync();
      const outcome = await running;
      expect(closeTimers).toBe(1);
      expect(outcome).toMatchObject({
        exitCode: 0,
        rawOutput: 'Completed answer.',
        errorMessage: null,
        tokenUsage: { outputTokens: 34, totalTokens: 46195 },
      });
    },
  );

  it('keeps the completed no-result usage from 5e3b9eff', () => {
    const c = collector('amp');
    c.onChunk(line(completed));
    expect(c.getTokenUsage()).toEqual({
      inputTokens: 4,
      cacheCreationTokens: 46157,
      outputTokens: 34,
      totalTokens: 46195,
      peakPromptTokens: 46161,
    });
  });

  it.each([undefined, null, 'max_tokens'])(
    'keeps output unknown and stdin open for stop_reason %s',
    (stop_reason) => {
      const onTurnEnd = vi.fn();
      const c = collector('amp', onTurnEnd);
      c.onChunk(line({ ...completed, message: { ...completed.message, stop_reason } }));
      expect(onTurnEnd).not.toHaveBeenCalled();
      expect(c.getTokenUsage()).toMatchObject({ outputTokens: null, totalTokens: 46161 });
    },
  );

  it('keeps measured tool-use output without closing stdin, including a killed run', () => {
    const onTurnEnd = vi.fn();
    const c = collector('amp', onTurnEnd);
    for (const [stop_reason, output_tokens] of [
      ['tool_use', 339],
      ['tool_use', 81],
      ['end_turn', 114],
    ] as const) {
      c.onChunk(
        line({
          ...completed,
          message: { ...completed.message, stop_reason, usage: { input_tokens: 4, output_tokens } },
        }),
      );
      if (stop_reason === 'tool_use') expect(onTurnEnd).not.toHaveBeenCalled();
    }
    expect(c.getTokenUsage()).toMatchObject({
      inputTokens: 12,
      outputTokens: 534,
      totalTokens: 546,
    });
    expect(c.getResult()).toBeNull();
    expect(onTurnEnd).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown output when a tool-use turn is followed by an incomplete assistant', () => {
    const c = collector('amp');
    for (const stop_reason of ['tool_use', null]) {
      c.onChunk(line({ ...completed, message: { ...completed.message, stop_reason } }));
    }
    expect(c.getTokenUsage()).toMatchObject({ outputTokens: null, totalTokens: 92322 });
  });

  it('does not trust another provider with the same final message shape', () => {
    const onTurnEnd = vi.fn();
    const c = collector(undefined, onTurnEnd);
    c.onChunk(line(completed));
    expect(onTurnEnd).not.toHaveBeenCalled();
    expect(c.getTokenUsage()).toMatchObject({ outputTokens: null, totalTokens: 46161 });
  });

  it.each([{ parent_tool_use_id: 'child' }, { error: 'api_error' }])(
    'ignores a child or failed assistant for completion: %j',
    (extra) => {
      const onTurnEnd = vi.fn();
      const c = collector('amp', onTurnEnd);
      c.onChunk(line({ ...completed, ...extra }));
      expect(onTurnEnd).not.toHaveBeenCalled();
      expect(c.getTokenUsage()?.outputTokens).toBeNull();
    },
  );

  it.each([undefined, -1, '34'])(
    'does not promote missing or invalid output usage: %s',
    (output_tokens) => {
      const c = collector('amp');
      c.onChunk(
        line({
          ...completed,
          message: { ...completed.message, usage: { ...completed.message.usage, output_tokens } },
        }),
      );
      expect(c.getTokenUsage()?.outputTokens).toBeNull();
    },
  );

  it('keeps unknown output if an earlier assistant was incomplete', () => {
    const c = collector('amp');
    c.onChunk(line({ ...completed, message: { ...completed.message, stop_reason: null } }));
    c.onChunk(line(completed));
    expect(c.getTokenUsage()?.outputTokens).toBeNull();
  });

  it('keeps result usage authoritative', () => {
    const c = collector('amp');
    c.onChunk(line(completed));
    c.onChunk(
      line({ type: 'result', subtype: 'success', usage: { input_tokens: 0, output_tokens: 0 } }),
    );
    expect(c.getTokenUsage()).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });
});
