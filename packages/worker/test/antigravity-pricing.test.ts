import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { CLI_PROVIDER_LIST, configService } from '@haive/shared';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import { executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { resolveInvocationCost } from '../src/queues/cli-exec/invocation-cost.js';
import { buildModelIdentity } from '../src/queues/cli-exec/model-identity.js';

const sandbox = vi.hoisted(() => vi.fn());
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<object>()),
  runInSandbox: sandbox,
}));

const providerId = '11111111-1111-4111-8111-111111111111';
const rateId = '22222222-2222-4222-8222-222222222222';
const model = 'gemini-helium-high';
const label = 'Gemini Helium (High)';
const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
let db: Database;

beforeEach(() => {
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  const fake = createFakeDb({
    cliProviders: schema.cliProviders,
    cliModelPrices: schema.cliModelPrices,
    cliPricingSync: schema.cliPricingSync,
  });
  db = fake.db as unknown as Database;
  fake.insert(schema.cliProviders, {
    id: providerId,
    userId: providerId,
    name: 'antigravity',
    label: 'agy',
    authMode: 'subscription',
    model: 'configured',
  });
  fake.insert(schema.cliModelPrices, {
    id: rateId,
    provider: 'antigravity',
    modelKey: model,
    source: 'manual',
    effectiveFrom: new Date(0),
    effectiveTo: null,
    rates: {
      inputRate: 1,
      outputRate: 2,
      cacheReadRate: null,
      cacheWriteRate: null,
      cacheWrite1hRate: null,
    },
  });
});
afterEach(() => vi.restoreAllMocks());

async function price(args: string[], env: Record<string, string> = {}) {
  const stdout =
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'done',
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    }) + '\n';
  sandbox.mockImplementationOnce(async (opts) => {
    opts.onStdoutChunk(stdout);
    return {
      stdout,
      stderr: '',
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      capturedLog: `Propagating selected model override to backend: label="${label}"`,
    };
  });
  const result = await executeCliSpec(
    { command: 'agy', args, env, outputFormat: 'antigravity-stream-json' },
    defaultDeps,
  );
  expect(result.tokenUsage).toMatchObject(usage);
  const cost = await resolveInvocationCost(db, {
    cliProviderId: providerId,
    providerName: 'antigravity',
    modelIdentity: result.modelIdentity ?? null,
    tokenUsage: result.tokenUsage ?? null,
    antigravityModelId: result.antigravityModelId,
  });
  return { cost, identity: result.modelIdentity };
}

it.each([
  { args: ['--model', model], requested: model },
  { args: ['--model', 'earlier', '-model=' + model], requested: 'earlier' },
  { args: ['--model=' + model], requested: null },
])(
  'prices the last Antigravity model argument in $args and keeps the recorded identity',
  async ({ args, requested }) => {
    const { cost, identity } = await price(args);
    expect(identity).toMatchObject({ requested, served: label, source: 'antigravity-log' });
    expect(cost).toMatchObject({
      modelKey: model,
      source: 'manual',
      priceRowId: rateId,
      billable: false,
      costUsd: 14,
    });
  },
);

it('leaves the CLI default unpriced even with a label, provider model and unrelated env fallback', async () => {
  const { cost } = await price([], { ANTHROPIC_MODEL: model });
  expect(cost).toMatchObject({ modelKey: null, source: 'none' });
});

it('uses the requested Antigravity id when only the recorded identity is available', async () => {
  const cost = await resolveInvocationCost(db, {
    cliProviderId: providerId,
    providerName: 'antigravity',
    tokenUsage: usage,
    modelIdentity: buildModelIdentity({
      specRequested: model,
      antigravityLog: 'selected model override to backend: label="Renamed upstream"',
    }),
  });
  expect(cost).toMatchObject({ modelKey: model, source: 'manual', billable: false });
});

it.each(CLI_PROVIDER_LIST.filter(({ name }) => name !== 'antigravity'))(
  'keeps served, requested, configured precedence for $name',
  async ({ name }) => {
    for (const [served, requested, expected] of [
      ['Served', 'Requested', 'served'],
      [null, 'Requested', 'requested'],
      [null, null, 'configured'],
    ] as const) {
      const cost = await resolveInvocationCost(db, {
        cliProviderId: providerId,
        providerName: name,
        tokenUsage: usage,
        modelIdentity: buildModelIdentity({ stream: { requested, served, billed: [] } }),
      });
      expect(cost?.modelKey).toBe(expected);
    }
  },
);
