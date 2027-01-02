import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as step from '@haive/shared/step';
import { serializeError } from '../src/logger/errors.js';

describe('public step entry', () => {
  it('exports the control constructors and DAG outcome helpers', () => {
    expect(Object.keys(step).sort()).toEqual([
      'AdvisedStepError',
      'DAG_BLOCKED_BY_MARKER',
      'DAG_DISPATCH_REFUSED_MARKER',
      'DAG_FINAL_FAILURE_MARKER',
      'DAG_NO_CHANGE_MARKER',
      'MiningRetryError',
      'MiningWaveError',
      'PROVIDER_CONTENT_FILTER_HEADLINE',
      'PromptBudgetExceededError',
      'ReopenStepFormError',
      'RetryableParseError',
      'StepPrepareDeferredError',
      'StepPrepareFormError',
      'StepPrepareParkError',
      'StepSupersededError',
      'TaskCancelledError',
      'classifyDagIssue',
      'dagBlockerReason',
      'issueBlocked',
      'issueDispatchRefused',
      'issueFinalFailure',
      'issueNoChange',
    ]);
  });

  it('preserves the control signals and their payloads', () => {
    expect(new step.StepPrepareParkError()).toMatchObject({
      name: 'StepPrepareParkError',
      message: "another advance owns this step's live invocation",
    });
    expect(new step.StepPrepareParkError('live ledger attempt').message).toBe(
      'live ledger attempt',
    );
    expect(new step.TaskCancelledError()).toMatchObject({
      name: 'TaskCancelledError',
      message: 'task cancelled',
    });
    expect(new step.AdvisedStepError('failed', 'diagnosis', 'advice')).toMatchObject({
      name: 'AdvisedStepError',
      message: 'failed',
      diagnosis: 'diagnosis',
      advice: 'advice',
    });
    expect(new step.RetryableParseError('invalid output')).toMatchObject({
      name: 'RetryableParseError',
      message: 'invalid output',
    });
    expect(new step.MiningRetryError(['reviewer'])).toMatchObject({
      name: 'MiningRetryError',
      agentIds: ['reviewer'],
      message: 'agent output unusable, re-roll: reviewer',
    });
    const dispatches = [{ agentId: 'reviewer', agentTitle: null, prompt: 'Review' }];
    expect(new step.MiningWaveError(dispatches)).toMatchObject({
      name: 'MiningWaveError',
      dispatches,
      message: 'second mining wave requested: 1 agent(s)',
    });
    expect(new step.ReopenStepFormError()).toMatchObject({
      name: 'ReopenStepFormError',
      message: 'step has another decision to present',
      notice: false,
      newAttempt: false,
      rerunPreForm: false,
    });
    expect(new step.ReopenStepFormError('Next batch', { notice: true }).notice).toBe(true);
  });

  it('keeps the wave prompts out of the serialized error the logger writes', () => {
    const prompt = `wave prompt ${randomBytes(16).toString('hex')}`;
    const err = new step.MiningWaveError([{ agentId: 'reviewer', agentTitle: null, prompt }]);
    expect(err.dispatches[0]?.prompt).toBe(prompt);
    expect(Object.keys(err)).not.toContain('dispatches');
    expect(JSON.stringify(serializeError(err))).not.toContain(prompt);
  });

  it.each([
    { label: 'omitted', options: undefined, expected: false },
    { label: 'notice only', options: { notice: true }, expected: false },
    { label: 'explicit false', options: { newAttempt: false }, expected: false },
    { label: 'explicit true', options: { newAttempt: true }, expected: true },
  ])('reopen newAttempt is $expected for $label options', ({ options, expected }) => {
    expect(new step.ReopenStepFormError('Next batch', options)).toMatchObject({
      name: 'ReopenStepFormError',
      message: 'Next batch',
      newAttempt: expected,
      notice: options?.notice === true,
    });
  });
});

it('opts into pre-form re-entry and exposes the canonical pause signal', () => {
  expect(new step.ReopenStepFormError('next', { rerunPreForm: true } as never)).toMatchObject({
    rerunPreForm: true,
    newAttempt: false,
  });
  expect(
    new (
      step as unknown as { StepPrepareDeferredError: new () => Error }
    ).StepPrepareDeferredError().name,
  ).toBe('StepPrepareDeferredError');
});

it('exposes a payload-free decision form signal', () => {
  const err = new step.StepPrepareFormError();
  expect(err).toBeInstanceOf(Error);
  expect(err).toMatchObject({
    name: 'StepPrepareFormError',
    message: 'pre-form dispatch requires a decision form',
  });
  expect(Object.keys(err)).toEqual(['name']);
});
