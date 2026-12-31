import { describe, it, expect, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { serializeError } from '@haive/shared/logger';
import type { ModelIdentity } from '@haive/shared';
import type { StepContext } from '../step-definition.js';
import { makeModelHealthStep, validateCanary } from './_model-health.js';

describe('validateCanary', () => {
  it('keeps the reply out of structured diagnostics even through a wrapper', () => {
    const reply = 'PRIVATE_REPLY';
    const failure = vi.fn(validateCanary);
    expect(() => failure(reply)).toThrow(reply);
    const err = failure.mock.results[0]!.value;
    expect(serializeError(err)).toEqual({
      type: 'CanaryValidationError',
      code: 'canary_validation_failed',
    });
    expect(JSON.stringify(serializeError(new Error('wrapped', { cause: err })))).not.toContain(
      reply,
    );
  });

  it('passes on the expected sentinel', () => {
    expect(() =>
      validateCanary('```json\n{"status":"ok","echo":"HAIVE_CANARY_OK"}\n```'),
    ).not.toThrow();
  });

  it('tolerates surrounding prose, case, and echo substring', () => {
    expect(() =>
      validateCanary(
        'Sure!\n```json\n{"status":"OK","echo":"prefix HAIVE_CANARY_OK suffix"}\n```\nDone.',
      ),
    ).not.toThrow();
  });

  it('accepts an already-parsed object (bypass-stub shape)', () => {
    expect(() => validateCanary({ status: 'ok', echo: 'HAIVE_CANARY_OK' })).not.toThrow();
  });

  it('throws on a chat greeting with no JSON', () => {
    expect(() => validateCanary('How can I help you today?')).toThrow(/fenced block|ignored/i);
  });

  it('throws on valid JSON that ignores the echo instruction', () => {
    expect(() => validateCanary('```json\n{"reply":"hello"}\n```')).toThrow(/echo|instruction/i);
  });

  it('throws on a wrong echo token', () => {
    expect(() => validateCanary('```json\n{"status":"ok","echo":"nope"}\n```')).toThrow();
  });

  it('throws on malformed JSON (no jsonrepair leniency)', () => {
    expect(() => validateCanary('```json\n{"status":"ok",}\n```')).toThrow(/parse/i);
  });

  it('throws on empty / null output', () => {
    expect(() => validateCanary('')).toThrow(/empty/i);
    expect(() => validateCanary(null)).toThrow(/empty/i);
  });

  it('embeds the raw model output in the failure message', () => {
    expect(() => validateCanary('Hello, I am an assistant.')).toThrow(/Hello, I am an assistant\./);
  });
});

describe('makeModelHealthStep', () => {
  it('builds an index-0 canary for the given pipeline', () => {
    const step = makeModelHealthStep('workflow');
    expect(step.metadata.id).toBe('00-model-health-workflow');
    expect(step.metadata.index).toBe(0);
    expect(step.metadata.workflowType).toBe('workflow');
    expect(step.metadata.requiresCli).toBe(true);
  });

  it('explains why the workflow checks the model before describing Continue', () => {
    const { description } = makeModelHealthStep('workflow').metadata;
    expect(description).toMatch(/before the workflow relies on .*Continue sends/i);
  });

  it('has a bypass stub that passes its own validation', () => {
    const step = makeModelHealthStep('onboarding');
    const stub = step.llm!.bypassStub!({ detected: null, formValues: {} });
    expect(() => validateCanary(stub)).not.toThrow();
  });
});

describe('model identity after a CLI switch', () => {
  const taskId = '00000000-0000-4000-8000-000000000001';
  const taskStepId = '00000000-0000-4000-8000-000000000002';
  const oldId = '00000000-0000-4000-8000-000000000003';
  const currentId = '00000000-0000-4000-8000-000000000004';
  const taskProvider = '00000000-0000-4000-8000-000000000005';
  const canaryProvider = '00000000-0000-4000-8000-000000000006';
  const prior = {
    requested: 'old',
    served: 'old',
    billed: [],
    source: 'stream-json',
    match: 'exact',
  };

  async function check(identity: ModelIdentity | null, invocationId: string | null = currentId) {
    const fake = createFakeDb({
      tasks: schema.tasks,
      cliInvocations: schema.cliInvocations,
      cliProviders: schema.cliProviders,
    });
    fake.insert(schema.cliProviders, { id: taskProvider, name: 'claude-code' });
    fake.insert(schema.cliProviders, { id: canaryProvider, name: 'codex', cliVersion: null });
    fake.insert(schema.tasks, {
      id: taskId,
      modelIdentity: prior,
      codexAppServer: { [canaryProvider]: { status: 'supported', providerCliVersion: null } },
    });
    fake.insert(schema.cliInvocations, {
      id: oldId,
      taskStepId,
      modelIdentity: prior,
      createdAt: new Date(1),
      supersededAt: new Date(2),
    });
    fake.insert(schema.cliInvocations, {
      id: currentId,
      cliProviderId: canaryProvider,
      taskStepId,
      modelIdentity: identity,
      createdAt: new Date(3),
      supersededAt: null,
    });
    const emitProgress = vi.fn();
    const warn = vi.fn();
    const ctx = {
      db: fake.db,
      cliProviderId: taskProvider,
      taskId,
      taskStepId,
      emitProgress,
      logger: { warn },
    } as unknown as StepContext;
    const output = await makeModelHealthStep('workflow').apply(ctx, {
      detected: null,
      formValues: {},
      iteration: 0,
      previousIterations: [],
      llmInvocationId: invocationId,
      llmOutput: { status: 'ok', echo: 'HAIVE_CANARY_OK' },
    });
    expect(warn).not.toHaveBeenCalled();
    return { output, emitProgress, stored: fake.rows(schema.tasks)[0]!.modelIdentity };
  }

  it('reports the verified transport of the canary when the task uses another CLI', async () => {
    const { emitProgress } = await check(null);
    expect(emitProgress).toHaveBeenCalledWith(
      expect.stringContaining('codex app-server verified: steering available.'),
    );
  });

  it('clears the previous identity when this invocation reported none', async () => {
    const { output, emitProgress, stored } = await check(null);
    expect(stored).toBeNull();
    expect(output).toMatchObject({
      modelIdentity: null,
      summary: expect.stringMatching(/did not report/i),
    });
    expect(emitProgress).toHaveBeenCalledWith(expect.stringMatching(/did not report/i));
  });

  it('keeps the requested model without claiming that it answered', async () => {
    const requested: ModelIdentity = {
      requested: 'configured',
      served: null,
      billed: [],
      source: 'provider-config',
      match: 'unknown',
    };
    const { output, emitProgress, stored } = await check(requested);
    expect(stored).toEqual(requested);
    expect(output).toMatchObject({ summary: expect.stringMatching(/did not report/i) });
    expect(emitProgress).not.toHaveBeenCalledWith(expect.stringContaining('running configured'));
  });

  it('records the model that answered this invocation', async () => {
    const identity: ModelIdentity = {
      requested: 'new',
      served: 'new',
      billed: [],
      source: 'stream-json',
      match: 'exact',
    };
    const { output, emitProgress, stored } = await check(identity);
    expect(stored).toEqual(identity);
    expect(output.modelIdentity).toEqual(identity);
    expect(emitProgress).toHaveBeenCalledWith(expect.stringContaining('running new'));
  });

  it.each([null, oldId])(
    'ignores history for a missing or superseded invocation (%s)',
    async (id) => {
      const { output, emitProgress } = await check(null, id);
      expect(output.modelIdentity).toBeNull();
      expect(emitProgress).not.toHaveBeenCalled();
    },
  );
});
