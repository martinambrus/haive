import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { configService, ConfigUnavailableError } from '@haive/shared';
import type { StepDefinition } from '../src/step-engine/step-definition.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const h = vi.hoisted(() => ({ dispose: vi.fn() }));
vi.mock('../src/step-engine/task-cancellation.js', () => ({
  pollTaskCancellation: () => ({
    signal: new AbortController().signal,
    throwIfCancelled: () => {},
    superseded: false,
    dispose: h.dispose,
  }),
}));

import { advanceStep } from '../src/step-engine/step-runner.js';

afterEach(() => {
  vi.restoreAllMocks();
  h.dispose.mockClear();
});

const row = {
  id: 'ts-1',
  taskId: 'task-1',
  stepId: 'ctx-step',
  stepIndex: 0,
  round: 0,
  runSeq: 0,
  status: 'running',
  errorMessage: null,
  output: null,
  formSchema: null,
  formValues: null,
  detectOutput: null,
  rerunGeneration: 0,
  startedAt: new Date('2027-01-01T00:00:00Z'),
  endedAt: null,
};

const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
  query: { tasks: { findFirst: async () => ({ id: 'task-1', status: 'running' }) } },
} as unknown as Database;

const step: StepDefinition = {
  metadata: {
    id: 'ctx-step',
    workflowType: 'env_replicate',
    index: 0,
    title: 'context step',
    description: 'context step',
    requiresCli: false,
  },
  async detect() {
    throw new Error('detect must not run when the context cannot be built');
  },
  async apply() {
    throw new Error('apply must not run when the context cannot be built');
  },
};

const muse = {
  id: 'prov-muse',
  userId: 'user-1',
  name: 'muse-code',
  label: 'Muse Code',
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
} as unknown as CliProviderRecord;

it('stops the cancellation poll when the step context cannot be built', async () => {
  const failure = new ConfigUnavailableError('getFresh');
  vi.spyOn(configService, 'getFresh').mockRejectedValue(failure);
  await expect(
    advanceStep({
      db,
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      stepDef: step,
      providers: [muse],
      runSeq: 0,
      moduleDeactivation: null,
      deps: {
        async enqueueCliInvocation() {
          throw new Error('no CLI invocation expected');
        },
      },
    } as Parameters<typeof advanceStep>[0]),
  ).rejects.toBe(failure);
  expect(h.dispose).toHaveBeenCalledTimes(1);
});
