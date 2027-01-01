import { beforeEach, expect, it, vi } from 'vitest';
import type { CliOutputFormat } from '../src/cli-adapters/types.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { calculateInvocationCompletion } from '../src/queues/cli-exec/invocation-completion.js';

const warning = vi.hoisted(() => vi.fn());
vi.mock('@haive/shared/logger', async (original) => {
  const actual = await original<typeof import('@haive/shared/logger')>();
  return {
    ...actual,
    logger: {
      ...actual.logger,
      child: (...args: Parameters<typeof actual.logger.child>) => {
        const child = actual.logger.child(...args);
        child.warn = warning;
        return child;
      },
    },
  };
});
beforeEach(() => {
  warning.mockClear();
});

async function run(
  log: string | null,
  outputFormat: CliOutputFormat = 'antigravity-stream-json',
  capturedModelLog?: string | null,
) {
  const stdout =
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'answer',
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    }) + '\n';
  return executePreparedInvocation({
    invocationId: 'agy-fixture',
    spec: {
      command: '/custom/agy',
      args: ['--model', 'gemini-4-neon-high'],
      env: {},
      outputFormat,
    },
    limits: {},
    runtime: {
      image: null,
      workdir: '/haive/workdir',
      mountRoot: '/haive/workdir',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner: async (_spec, options) => {
        options.onStdoutChunk?.(stdout);
        return {
          exitCode: 0,
          stdout,
          stderr: '',
          durationMs: 1,
          timedOut: false,
          capturedLog: log,
          ...(capturedModelLog !== undefined ? { capturedModelLog } : {}),
        };
      },
    },
    sinks: { chunk: async () => {} },
  });
}

it.each([
  [null, 'Antigravity run captured no diagnostic log, so no model label was examined'],
  [
    '',
    'Antigravity diagnostic has no complete model evidence; extraction limits were exceeded or the VOLATILE label pattern may no longer match',
  ],
  [
    'Vendor reworded the model-selection line',
    'Antigravity diagnostic has no complete model evidence; extraction limits were exceeded or the VOLATILE label pattern may no longer match',
  ],
])('warns once when an agy log has no label: %s', async (log, message) => {
  const result = await run(log);
  expect(warning).toHaveBeenCalledExactlyOnceWith({ invocationId: 'agy-fixture' }, message);
  expect(result.modelIdentity).toMatchObject({
    served: null,
    requested: 'gemini-4-neon-high',
    match: 'unknown',
  });
});

it('retains all raw labels in the production completion without a model sink', async () => {
  const rawLabels = ['Gemini Neon (High)', 'Gemini Helium (High)'];
  const result = await run(
    rawLabels.map((label) => `selected model override to backend: label="${label}"`).join('\n'),
  );
  const write = calculateInvocationCompletion({
    result,
    providerName: 'antigravity',
    assignedAgentIds: [],
    cost: null,
    durationMs: 1,
    finalErrorMessage: null,
  });
  expect(write.modelIdentity).toMatchObject({
    rawLabels,
    served: 'Gemini Helium (High)',
    match: 'differs',
  });
  expect(warning).not.toHaveBeenCalled();
});

it('does not warn for a non-agy run with no diagnostic label', async () => {
  await run(null, 'codex-jsonl');
  expect(warning).not.toHaveBeenCalled();
});

it('uses whole-log identity evidence while keeping the diagnostic tail separate', async () => {
  const rawLabels = ['Gemini Helium (High)', 'Gemini Neon (High)'];
  const result = await run(
    'diagnostic tail',
    'antigravity-stream-json',
    rawLabels.map((label) => `selected model override to backend: label="${label}"`).join('\n'),
  );
  expect(result.modelIdentity).toMatchObject({ rawLabels, match: 'differs' });
  expect(result.providerDiagnosticLog).toBe('diagnostic tail');
  expect(warning).not.toHaveBeenCalled();
});
it('does not trust a tail label when whole-log evidence is incomplete', async () => {
  const result = await run(
    'selected model override to backend: label="Gemini Neon (High)"',
    'antigravity-stream-json',
    null,
  );
  expect(result.modelIdentity).toMatchObject({ served: null, rawLabels: [], match: 'unknown' });
  expect(warning).toHaveBeenCalledOnce();
});
