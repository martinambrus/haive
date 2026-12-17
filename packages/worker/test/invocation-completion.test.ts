import { describe, expect, it } from 'vitest';
import { calculateInvocationCompletion } from '../src/queues/cli-exec/invocation-completion.js';
import { PROVIDER_FATAL_HEADLINES } from '../src/queues/cli-exec/failure-class.js';

// Pin the old handler's complete write projection: no timing or task/queue effects in the seam.
describe('supplied completion calculation', () => {
  it('normalizes absent evidence and preserves the supplied duration, failure and assignments', () => {
    const message = `${PROVIDER_FATAL_HEADLINES.auth} — log in`;
    const value = calculateInvocationCompletion({
      result: { exitCode: 0, rawOutput: '', parsedOutput: null, errorMessage: message },
      providerName: 'amp',
      assignedAgentIds: ['reviewer'],
      cost: null,
      durationMs: 42,
      finalErrorMessage: message,
    });
    expect(value).toEqual({
      exitCode: 0,
      rawOutput: '',
      parsedOutput: null,
      streamLog: null,
      cleanTranscript: null,
      tokenUsage: null,
      modelIdentity: null,
      compaction: null,
      apiDurationMs: null,
      toolUsage: expect.objectContaining({
        coverage: 'none',
        agents: expect.objectContaining({ assigned: ['reviewer'] }),
      }),
      cost: null,
      durationMs: 42,
      errorMessage: message,
      providerFatalClass: 'auth',
    });
    expect(value).not.toHaveProperty('endedAt');
  });
  it('carries usage, model, tools, transcripts and the cost snapshot without inventing fields', () => {
    const result = {
      exitCode: 0,
      rawOutput: 'answer',
      parsedOutput: { answer: true },
      errorMessage: null,
      streamLog: 'raw',
      cleanTranscript: { segments: [] },
      tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      modelIdentity: null,
      compaction: null,
      apiDurationMs: 8,
    };
    const value = calculateInvocationCompletion({
      result,
      providerName: 'codex',
      assignedAgentIds: [],
      cost: null,
      durationMs: 12,
      finalErrorMessage: null,
    });
    expect(value).toMatchObject({
      ...result,
      durationMs: 12,
      providerFatalClass: null,
      cost: null,
    });
    expect(value.tokenUsage).toBe(result.tokenUsage);
    expect(value.cleanTranscript).toBe(result.cleanTranscript);
    expect(value.toolUsage?.coverage).toBe('none');
    expect(result).not.toHaveProperty('toolUsage');
  });
});
