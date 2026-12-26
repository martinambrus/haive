import { nextRevisitRetry } from './task-claim-continuation.js';
import { describe, expect, it } from 'vitest';
import { runIsLive, runNeverAnswered, runnerAdmissionFailure } from './run-wait.js';
import {
  CLI_PREEMPTED_HEADLINE,
  CLI_RUNNER_WAIT_HEADLINE,
} from '../queues/cli-exec/failure-class.js';

describe('runIsLive', () => {
  it('is live for a run neither ended nor superseded', () => {
    expect(runIsLive({ endedAt: null, supersededAt: null })).toBe(true);
  });

  it('is not live once the run ended', () => {
    expect(runIsLive({ endedAt: new Date(), supersededAt: null })).toBe(false);
  });

  it('is not live for a run superseded before it started', () => {
    expect(runIsLive({ endedAt: null, supersededAt: new Date() })).toBe(false);
  });
});

describe('runNeverAnswered', () => {
  it('is true for a run that never started', () => {
    expect(runNeverAnswered({ errorMessage: null, startedAt: null, supersededAt: null })).toBe(
      true,
    );
  });

  it('is true for a started run the preemption sweeper killed', () => {
    expect(
      runNeverAnswered({
        errorMessage: `${CLI_PREEMPTED_HEADLINE}: killed for a higher-priority task`,
        startedAt: new Date(),
        supersededAt: null,
      }),
    ).toBe(true);
  });

  it('is true for a started run a Retry, Resume or Stop superseded', () => {
    expect(
      runNeverAnswered({ errorMessage: null, startedAt: new Date(), supersededAt: new Date() }),
    ).toBe(true);
  });

  it('is false for a started run neither preempted nor superseded', () => {
    expect(
      runNeverAnswered({ errorMessage: null, startedAt: new Date(), supersededAt: null }),
    ).toBe(false);
  });
});

it.each(['cli_auth_busy', 'cli_auth_probe_unknown'])('DAG %s spends no retry budget', (code) => {
  expect(
    runNeverAnswered({
      startedAt: new Date(),
      supersededAt: null,
      errorMessage: `${code}: admission will retry`,
    }),
  ).toBe(true);
});

it('only treats an ended, unstarted, unsuperseded runner failure as blocked admission', () => {
  const refused = {
    startedAt: null,
    endedAt: new Date(),
    supersededAt: null,
    exitCode: -1,
    errorMessage: CLI_RUNNER_WAIT_HEADLINE,
  };
  expect(runnerAdmissionFailure(refused)).toBe(CLI_RUNNER_WAIT_HEADLINE);
  for (const patch of [
    { startedAt: new Date() },
    { endedAt: null },
    { supersededAt: new Date() },
    { exitCode: 137 },
    { errorMessage: null },
  ]) {
    expect(runnerAdmissionFailure({ ...refused, ...patch })).toBeNull();
  }
});

it('holds the claim revisit after two replacements even when every run was unstarted', () => {
  const first = nextRevisitRetry();
  expect(first).toBe(1);
  const second = nextRevisitRetry(first!);
  expect(second).toBe(2);
  expect(nextRevisitRetry(second!)).toBeNull();
});
