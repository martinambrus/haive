import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import type { SubAgentInvocation } from '../../cli-adapters/types.js';
import type { CliExecutionResult } from '../../cli-executor/index.js';
import { trailingTimeoutInfo } from '../../step-engine/step-runner.js';
import * as execCore from './exec-core.js';
import {
  CLI_PREEMPTED_HEADLINE,
  CLI_TIMEOUT_HEADLINE,
  isCliPreemptionFailure,
  isCliTimeoutFailure,
  isFreeRedispatch,
  withoutPreemptions,
} from './failure-class.js';
import { calculateInvocationCompletion } from './invocation-completion.js';
import { executeSubAgentSequential } from './sub-agent.js';

vi.mock('./images.js', () => ({ resolveSandboxImageTag: async () => 'image:tag' }));
vi.mock('./resolvers.js', () => ({
  resolveAuthMounts: async () => [],
  resolveEffectiveEgressDomains: () => [],
  resolveTaskEgressOverride: async () => null,
  resolveMcpExtraFiles: async () => ({ files: [], extraArgs: [] }),
}));
vi.mock('./app-reach.js', () => ({ resolveAppReach: async () => null }));

afterEach(() => {
  vi.restoreAllMocks();
});

async function failStep(failure: Partial<CliExecutionResult>, step: 'scan' | 'synthesis' = 'scan') {
  const taskStepId = randomUUID();
  const invocationId = randomUUID();
  const provider = { id: randomUUID(), name: 'gemini', envVars: null, cliArgs: null };
  const fake = createFakeDb({
    cliProviders: schema.cliProviders,
    cliInvocations: schema.cliInvocations,
  });
  fake.insert(schema.cliProviders, provider);
  const db = fake.db as unknown as Database;
  const spec: SubAgentInvocation = {
    mode: 'sequential',
    steps: [{ id: 'scan', prompt: 'Scan', expectJsonOutput: false }],
    synthesis: { id: 'synthesis', prompt: 'Summarize', expectJsonOutput: false },
  };
  const success = {
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
  };
  const spawn = vi.fn(async () => ({ ...success, exitCode: 1, ...failure }));
  if (step === 'synthesis') spawn.mockResolvedValueOnce(success);
  vi.spyOn(execCore, 'createSandboxSpawner').mockReturnValue(
    Object.assign(spawn, { publishesRawOutput: false }),
  );
  const result = await executeSubAgentSequential(
    db,
    {
      kind: 'subagent_sequential',
      cliProviderId: provider.id,
      invocationId,
      taskId: randomUUID(),
      taskStepId,
      userId: randomUUID(),
      spec,
    },
    {},
    null,
    '/work',
    [],
    [],
    false,
    false,
  );
  const stored = calculateInvocationCompletion({
    result,
    providerName: provider.name,
    assignedAgentIds: [],
    cost: null,
    durationMs: 1,
    finalErrorMessage: execCore.interpretCliFailure(result, provider.name),
  });
  fake.insert(schema.cliInvocations, {
    ...stored,
    id: invocationId,
    taskStepId,
    mode: 'subagent_emulated',
  });
  return {
    formatted: result.errorMessage,
    exitCode: stored.exitCode,
    stored: stored.errorMessage,
    timeout: isCliTimeoutFailure(stored),
    ladder: await trailingTimeoutInfo(db, taskStepId),
    preempted: isCliPreemptionFailure(stored),
    free: isFreeRedispatch({ ...stored, startedAt: new Date(0) }),
    rowsAfterFiltering: withoutPreemptions([stored, stored, stored]).length,
  };
}

it.each([0, 137, null])('keeps the sequential timeout budget on exit %s', async (exitCode) => {
  const error = `${CLI_TIMEOUT_HEADLINE} (45m).`;
  const message = `${error} [sub-agent step scan]`;
  expect(await failStep({ exitCode, error, timedOut: true })).toEqual({
    formatted: message,
    exitCode,
    stored: message,
    timeout: true,
    ladder: { attempts: 1, lastBudgetMinutes: 45 },
    preempted: false,
    free: false,
    rowsAfterFiltering: 3,
  });
});

it.each([0, 137, null])('keeps sequential preemptions free on exit %s', async (exitCode) => {
  const error = `${CLI_PREEMPTED_HEADLINE}. The step re-runs automatically.`;
  const message = `${error} [sub-agent step scan]`;
  expect(await failStep({ exitCode, error })).toEqual({
    formatted: message,
    exitCode,
    stored: message,
    timeout: false,
    ladder: { attempts: 0, lastBudgetMinutes: null },
    preempted: true,
    free: true,
    rowsAfterFiltering: 0,
  });
});

it('restores a null exit when synthesis times out after a successful scan', async () => {
  const error = `${CLI_TIMEOUT_HEADLINE} (45m).`;
  const message = `${error} [sub-agent step synthesis]`;
  expect(await failStep({ exitCode: null, error, timedOut: true }, 'synthesis')).toMatchObject({
    exitCode: null,
    formatted: message,
    stored: message,
    ladder: { attempts: 1, lastBudgetMinutes: 45 },
  });
});

it('maps a null exit without a kill headline to exit 1 and the generic message', async () => {
  const message = 'sub-agent script exited non-zero';
  expect(await failStep({ exitCode: null })).toMatchObject({
    exitCode: 1,
    formatted: message,
    stored: message,
  });
});

it('does not reclassify a timeout from partial output when the process has no exit code', async () => {
  const error = `${CLI_TIMEOUT_HEADLINE} (45m).`;
  const result = await failStep({
    exitCode: null,
    error,
    timedOut: true,
    stdout: 'Unauthorized 401',
  });
  expect(result.stored).toBe(`${error} [sub-agent step scan]`);
});

it.each([
  ['spawn error', 'spawn failed', 'ignored'],
  ['embedded preemption', `quoted ${CLI_PREEMPTED_HEADLINE}`, ''],
  ['embedded timeout in stderr', undefined, `quoted ${CLI_TIMEOUT_HEADLINE} (45m).`],
  ['leading preemption in stderr', undefined, `${CLI_PREEMPTED_HEADLINE}.`],
] as const)('keeps generic sequential failure wording for %s', async (_, error, stderr) => {
  const message = `sub-agent step scan failed: ${error ?? stderr}`;
  expect(await failStep({ error, stderr })).toEqual({
    formatted: message,
    exitCode: 1,
    stored: message,
    timeout: false,
    ladder: { attempts: 0, lastBudgetMinutes: null },
    preempted: false,
    free: false,
    rowsAfterFiltering: 3,
  });
});
