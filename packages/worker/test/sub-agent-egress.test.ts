import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { CliExecJobPayload, CliNetworkPolicy } from '@haive/shared';
import type { SubAgentInvocation } from '../src/cli-adapters/types.js';

const h = vi.hoisted(() => ({ policies: [] as unknown[] }));
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeCliSpec: async (...args: unknown[]) => {
    h.policies.push(args[8]);
    return {};
  },
  createSandboxSpawner: (...args: unknown[]) => {
    h.policies.push(args[4]);
    return vi.fn();
  },
}));
vi.mock('../src/queues/cli-exec/images.js', () => ({
  resolveSandboxImageTag: async () => 'image:tag',
}));
vi.mock('../src/queues/cli-exec/resolvers.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/queues/cli-exec/resolvers.js')>()),
  resolveAuthMounts: async () => [],
  resolveEffectiveEgressDomains: () => [],
  resolveMcpExtraFiles: async () => ({ files: [], extraArgs: [] }),
}));
vi.mock('../src/queues/cli-exec/app-reach.js', () => ({ resolveAppReach: async () => null }));
vi.mock('../src/queues/cli-exec/running-usage.js', () => ({ makeUsageSnapshotPersister: vi.fn() }));
vi.mock('../src/cli-executor/index.js', () => ({
  defaultCliSpawner: vi.fn(),
  runSequentialSubAgent: async () => ({ exitCode: 0, trace: [], collected: {}, synthesis: null }),
}));
import {
  executeSubAgentNative,
  executeSubAgentSequential,
} from '../src/queues/cli-exec/sub-agent.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';

const providerPolicy: CliNetworkPolicy = { mode: 'full' } as CliNetworkPolicy;
const override = { mode: 'none', domains: [], ips: [] } as unknown as CliNetworkPolicy;
const provider = {
  id: 'p',
  name: 'claude-code',
  envVars: null,
  cliArgs: null,
  authMode: 'subscription',
  networkPolicy: providerPolicy,
};
function dbWith(metadata: unknown): Database {
  return {
    query: {
      cliProviders: { findFirst: async () => provider },
      tasks: { findFirst: async () => ({ metadata }) },
    },
  } as unknown as Database;
}
async function run(mode: 'native' | 'sequential', metadata: unknown) {
  const invocation: SubAgentInvocation = {
    mode,
    steps: [{ id: 'a', collectInto: 'o', prompt: 'p', expectJsonOutput: false }],
    synthesis: { id: 'synthesis', prompt: 's', expectJsonOutput: false },
  };
  const payload = {
    cliProviderId: 'p',
    taskId: 't1',
    spec: invocation,
  } as unknown as CliExecJobPayload;
  const db = dbWith(metadata);
  if (mode === 'native')
    await executeSubAgentNative(db, payload, defaultDeps, {}, null, '/work', [], [], false, false);
  else await executeSubAgentSequential(db, payload, {}, null, '/work', [], [], false, false);
}
beforeEach(() => {
  h.policies.length = 0;
});
it.each(['native', 'sequential'] as const)(
  'applies the task egress override to the %s spawner',
  async (mode) => {
    await run(mode, { egress: override });
    expect(h.policies).toEqual([override]);
  },
);
it.each(['native', 'sequential'] as const)(
  'keeps the provider policy for %s when the task has no override',
  async (mode) => {
    await run(mode, {});
    expect(h.policies).toEqual([providerPolicy]);
  },
);
