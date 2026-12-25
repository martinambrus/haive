import { describe, it, expect } from 'vitest';
import {
  didNotCompleteIssue,
  miningInvocationId,
  miningLossNote,
  miningOutcome,
  shouldRerollMiningAgent,
  shouldRetryMiningTerminalFailure,
} from './mining-failure.js';
import { overrideOr } from './dispatch-timeout.js';
import {
  MODEL_CAPABILITY_HEADLINES,
  OUTPUT_TRUNCATION_HEADLINE,
} from '../queues/cli-exec/failure-class.js';
import type { AgentMiningResult } from './step-definition.js';

const done = (agentId: string, rawOutput: string | null): AgentMiningResult => ({
  agentId,
  agentTitle: agentId,
  status: 'done',
  output: null,
  rawOutput,
  errorMessage: null,
});
const failed = (agentId: string, errorMessage: string | null): AgentMiningResult => ({
  agentId,
  agentTitle: agentId,
  status: 'failed',
  output: null,
  rawOutput: null,
  errorMessage,
});

describe('miningLossNote', () => {
  it('says nothing when every agent answered', () => {
    expect(miningLossNote('specialist', [done('a', '{}'), done('b', '{}')])).toBeUndefined();
  });

  it('names the lost agents and why, with the count of what was asked for', () => {
    const note = miningLossNote('specialist', [
      done('kept', '{}'),
      failed('gone', 'CLI process exceeded its time budget (30m).'),
    ]);
    expect(note).toContain('1 of 2 specialists');
    expect(note).toContain('gone');
    expect(note).toContain('exceeded its time budget');
  });

  it('says "no output" rather than nothing when the failure carried no diagnosis', () => {
    expect(miningLossNote('specialist', [failed('gone', null)])).toContain('`gone` (no output)');
  });

  it('is a banner, not a log: a huge stderr cannot push the sentence off the page', () => {
    const note = miningLossNote('specialist', [failed('gone', 'x'.repeat(5000))])!;
    expect(note.length).toBeLessThan(400);
  });

  it('shows the agent and its reason as literal code', () => {
    const note = miningLossNote('specialist', [
      failed('a_b*c*', 'Traceback in __init__.py: <tok>\nback`tick'),
    ]);
    expect(note).toContain('`a_b*c*` (``Traceback in __init__.py: <tok> back`tick``)');
  });

  it('elides past the first few agents rather than listing a whole fan-out', () => {
    const lost = Array.from({ length: 12 }, (_, i) => failed(`a${i}`, 'died'));
    const note = miningLossNote('specialist', lost)!;
    expect(note).toContain('12 of 12 specialists');
    expect(note).toContain('and 4 more');
  });
});

describe('miningOutcome', () => {
  it('tells a dead agent apart from one that was never dispatched', () => {
    const results = [done('a', '{}'), failed('b', 'boom')];
    expect(miningOutcome(results, 'a')).toEqual({ kind: 'done', raw: '{}' });
    expect(miningOutcome(results, 'b')).toEqual({ kind: 'failed', errorMessage: 'boom' });
    expect(miningOutcome(results, 'c')).toEqual({ kind: 'absent' });
  });

  it('reports a done agent that emitted nothing as done, not absent', () => {
    // It WAS asked and it answered with silence — a different fact from never asking,
    // and the caller degrades on it rather than skipping it.
    expect(miningOutcome([done('a', null)], 'a')).toEqual({ kind: 'done', raw: null });
  });
});

describe('didNotCompleteIssue', () => {
  it('carries the runtime cause so the reader knows which fix applies', () => {
    expect(didNotCompleteIssue('Peer review', 'CLI process exceeded its time budget (30m).')).toBe(
      'Peer review did not complete: CLI process exceeded its time budget (30m). Re-run this step.',
    );
  });

  it('still says something useful with no cause recorded', () => {
    expect(didNotCompleteIssue('Peer review', null)).toContain('did not complete');
    expect(didNotCompleteIssue('Peer review', '   ')).toContain('did not complete');
  });
});

describe('shouldRetryMiningTerminalFailure', () => {
  it('retries a budget timeout — the case the prose-only regex missed', () => {
    // "exceeded its time budget" contains neither "timeout" nor "timed out", so the old
    // word-boundary regex never matched it and the reviewer that most needed a re-roll
    // was the only one that never got one.
    expect(
      shouldRetryMiningTerminalFailure(failed('a', 'CLI process exceeded its time budget (30m).')),
    ).toBe(true);
  });

  it('does NOT retry a snapshot refusal, whatever the file it names', () => {
    const msg =
      'SNAPSHOT_INVALID: Committed snapshot refused: "src/timeout.ts" has an unsupported git file mode.';
    expect(shouldRetryMiningTerminalFailure(failed('a', msg))).toBe(false);
  });

  it('retries the other infrastructure kills', () => {
    for (const msg of [
      'CLI invocation orphaned by a worker restart (worker exited mid-run)',
      'CLI run preempted for a higher-priority task.',
      'stream ended prematurely',
      'socket hang up',
      'fetch failed',
    ]) {
      expect(shouldRetryMiningTerminalFailure(failed('a', msg))).toBe(true);
    }
  });

  it('does NOT retry a deliberate stop, a cancel, or an unavailable provider', () => {
    // "cli process was stopped" reads as transient to the generic classifier, which is why
    // the veto list is checked first: the user asked for it to stop.
    for (const msg of [
      'CLI process was stopped before it finished (cancelled or timed out).',
      'task cancelled',
      'no cli provider available: every provider is disabled',
    ]) {
      expect(shouldRetryMiningTerminalFailure(failed('a', msg))).toBe(false);
    }
  });

  it('retries a CLI that could not read its own config — the auth-volume race', () => {
    // The exact string from the incident: a mining agent booted while a sibling's root
    // helper held ~/.codex, died, and burned none of its 3-attempt budget because no
    // vocabulary here covered it.
    expect(
      shouldRetryMiningTerminalFailure(
        failed(
          'knowledge-miner',
          'Error: thread/start: thread/start failed: failed to load configuration: Failed to read config file /home/node/.codex/config.toml: Permission denied (os error 13) (code -32600)',
        ),
      ),
    ).toBe(true);
    expect(
      shouldRetryMiningTerminalFailure(failed('a', "EACCES: permission denied, open '/x'")),
    ).toBe(true);
  });

  it('does not read a plain "permission denied" in an agent\'s own output as its own death', () => {
    // The diagnostic is errorMessage + rawOutput, so the narrow markers are what keep an
    // agent REPORTING a permission problem apart from an agent KILLED by one.
    expect(
      shouldRetryMiningTerminalFailure({
        ...failed('a', 'the agent produced no parseable output'),
        rawOutput: 'I tried to open /etc/shadow and got permission denied, so I moved on.',
      }),
    ).toBe(false);
  });

  it('still vetoes a cancel that also mentions a config read', () => {
    // The veto list is checked before any transient vocabulary, this one included.
    expect(
      shouldRetryMiningTerminalFailure(
        failed('a', 'CLI process was stopped before it finished: failed to read config file'),
      ),
    ).toBe(false);
  });

  it('retries a reply cut at the output limit, by its headline and not by its wording', () => {
    expect(
      shouldRetryMiningTerminalFailure(failed('a', `${OUTPUT_TRUNCATION_HEADLINE} — cut off`)),
    ).toBe(true);
    expect(
      shouldRetryMiningTerminalFailure({
        ...failed('a', 'the agent produced no parseable output'),
        rawOutput: `${OUTPUT_TRUNCATION_HEADLINE} — quoted by the agent`,
      }),
    ).toBe(false);
  });

  it('retries each model-capability class, whose learned remedy changes the request', () => {
    for (const headline of Object.values(MODEL_CAPABILITY_HEADLINES)) {
      expect(shouldRetryMiningTerminalFailure(failed('a', `${headline} — hint.`))).toBe(true);
    }
  });

  it('retries a truncation whose partial reply discusses cancellation or a fatal error', () => {
    for (const prose of ['the task cancelled branch never runs', 'HTTP 401 Unauthorized here']) {
      expect(
        shouldRetryMiningTerminalFailure({
          ...failed('a', `${OUTPUT_TRUNCATION_HEADLINE} — cut off`),
          rawOutput: prose,
        }),
      ).toBe(true);
    }
  });

  it('does not retry a capability or truncation headline a cancel also names', () => {
    expect(
      shouldRetryMiningTerminalFailure(
        failed('a', `${OUTPUT_TRUNCATION_HEADLINE} — task cancelled`),
      ),
    ).toBe(false);
  });

  it('does not retry a successful agent or an unclassifiable failure', () => {
    expect(shouldRetryMiningTerminalFailure(done('a', 'fine'))).toBe(false);
    expect(shouldRetryMiningTerminalFailure(failed('a', null))).toBe(false);
    expect(shouldRetryMiningTerminalFailure(failed('a', 'the model disagreed with itself'))).toBe(
      false,
    );
  });
});

describe('shouldRerollMiningAgent', () => {
  it('re-rolls an agent that RAN — its prose usually parses on a fresh roll', () => {
    expect(shouldRerollMiningAgent([done('a', 'prose, no json')], 'a')).toBe(true);
  });

  it('re-rolls an agent killed by infrastructure', () => {
    expect(
      shouldRerollMiningAgent([failed('a', 'CLI process exceeded its time budget (30m).')], 'a'),
    ).toBe(true);
  });

  it('refuses an agent that died on a fatal provider failure a retry cannot clear', () => {
    // The bug this exists for: retryOnInvocationFailure vetoed the re-run at the barrier,
    // then apply() asked for the same agent through MiningRetryError and got it — a second
    // wave of doomed calls into an exhausted quota.
    //
    // Only these two. A rate limit needs a window that has not moved and an auth failure needs
    // a human, so both spend a run to learn nothing; 5xx is the opposite and is covered below.
    for (const msg of [
      'Provider rate limit or quota exhausted — the provider usage limit is exhausted. (429)',
      'CLI authentication failed — re-authenticate your CLI.',
    ]) {
      expect(shouldRerollMiningAgent([failed('a', msg)], 'a')).toBe(false);
    }
  });

  it('re-rolls a 5xx rather than parking the whole task on it', () => {
    // A server error is usually seconds long. Parking the task on the outage watch because one
    // agent of twelve caught it is far heavier than trying again — and the watch still arms
    // once the per-agent budget is spent, because the final failed row keeps its class.
    expect(
      shouldRerollMiningAgent(
        [failed('a', 'Provider server error (service unavailable) — 503.')],
        'a',
      ),
    ).toBe(true);
  });

  it('re-rolls a provider fault the prose never named', () => {
    // MEASURED: four of one round's five dead verifiers carried this verbatim and matched
    // nothing — the transient list had connection closed/reset/aborted/dropped, not LOST.
    // Keyed on the terminal_reason stamp stream.ts writes, so the next reword still matches.
    expect(
      shouldRerollMiningAgent(
        [
          failed(
            'a',
            'LLM run reported a failure (terminal_reason "api_error"): API Error: Connection lost mid-response.',
          ),
        ],
        'a',
      ),
    ).toBe(true);
  });

  it('still refuses an api_error that is really a rate limit', () => {
    // The stamp alone is not enough: a 429 carries it too, and the fatal class must win.
    expect(
      shouldRerollMiningAgent(
        [
          failed(
            'a',
            'Provider rate limit or quota exhausted (terminal_reason "api_error"): 429 too many requests',
          ),
        ],
        'a',
      ),
    ).toBe(false);
  });

  it('refuses a deliberate stop and an unclassifiable failure', () => {
    expect(
      shouldRerollMiningAgent(
        [failed('a', 'CLI process was stopped before it finished (cancelled or timed out).')],
        'a',
      ),
    ).toBe(false);
    expect(shouldRerollMiningAgent([failed('a', null)], 'a')).toBe(false);
  });

  it('refuses an agent that was never dispatched', () => {
    expect(shouldRerollMiningAgent([done('a', '{}')], 'b')).toBe(false);
  });
});

describe('overrideOr', () => {
  const step = (cliTimeoutOverrideMs: number | null) =>
    ({ cliTimeoutOverrideMs }) as Parameters<typeof overrideOr>[0];

  it("uses the user's override in place of the caller's budget", () => {
    expect(overrideOr(step(90 * 60_000), 30 * 60_000)).toBe(90 * 60_000);
  });

  it('falls back to the declared budget when no override is set', () => {
    expect(overrideOr(step(null), 30 * 60_000)).toBe(30 * 60_000);
    expect(overrideOr(step(0), 30 * 60_000)).toBe(30 * 60_000);
  });

  it('leaves an undeclared budget undeclared rather than inventing one', () => {
    expect(overrideOr(step(null), undefined)).toBeUndefined();
    expect(overrideOr(step(90 * 60_000), undefined)).toBe(90 * 60_000);
  });
});

describe('miningInvocationId', () => {
  const withInvocation = (agentId: string, invocationId: string | null): AgentMiningResult => ({
    agentId,
    agentTitle: agentId,
    invocationId,
    status: 'done',
    output: null,
    rawOutput: '{}',
    errorMessage: null,
  });

  it('returns the invocation the named agent ran as', () => {
    const results = [withInvocation('peer-reviewer', 'inv-1'), withInvocation('sec', 'inv-2')];
    expect(miningInvocationId(results, 'sec')).toBe('inv-2');
  });

  it('is null for an agent absent from the batch', () => {
    expect(miningInvocationId([withInvocation('peer-reviewer', 'inv-1')], 'nope')).toBeNull();
  });

  it('is null when the agent never reached dispatch', () => {
    // Recorder treats null as "cannot name one" rather than guessing.
    expect(miningInvocationId([withInvocation('peer-reviewer', null)], 'peer-reviewer')).toBeNull();
  });
});
