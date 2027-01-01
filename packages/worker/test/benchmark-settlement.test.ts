import { observedVersionWithProbe } from '../src/benchmark/cli-version-probe.js';
import { randomBytes } from 'node:crypto';
import { buildModelIdentity } from '../src/queues/cli-exec/model-identity.js';
import { describe, expect, it } from 'vitest';
import type { CliTokenUsage, LivePriceRow } from '@haive/shared';
import { runResultSchema, type RunResult } from '@haive/module-benchmarks/contracts';
import { assertSafeData } from '@haive/module-benchmarks/pack-codec';
import type { InvocationEvidence } from '../src/queues/cli-exec/invocation-evidence.js';
import {
  EXCLUSION_CODES,
  settle,
  settleSafely,
  type SettledOutcome,
  type SettlementEvidence,
} from '../src/benchmark/settlement.js';

const STAMP = '2026-01-01T00:00:00.000Z';
const END = '2026-01-01T00:01:00.000Z';
const MODEL = 'claude-sonnet-5';

const row: LivePriceRow = {
  id: 'row-1',
  provider: 'claude-code',
  modelKey: MODEL,
  source: 'litellm',
  rates: {
    inputRate: 3,
    outputRate: 15,
    cacheReadRate: 0.3,
    cacheWriteRate: 3.75,
    cacheWrite1hRate: 6,
  },
  effectiveFrom: new Date('2026-01-01'),
};

function evidence(over: Partial<InvocationEvidence> = {}): InvocationEvidence {
  return {
    raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: true },
    termination: { cause: 'exit', phase: 'after-create' },
    send: { stdinWritten: true, stdinClosed: true, turnSent: false, turnAccepted: false },
    models: [{ channel: 'served', model: MODEL, source: 'stream-json' }],
    cleanup: { status: 'verified-absent' },
    cleanupChecks: [],
    cleanupFailures: [],
    ...over,
  };
}
const usage = (over: Partial<CliTokenUsage> = {}): CliTokenUsage => ({
  inputTokens: 100,
  outputTokens: 50,
  totalTokens: 150,
  cacheReadTokens: 10,
  cacheCreationTokens: 5,
  ...over,
});
const verifiedPolicy = {
  version: 1,
  transport: 'x',
  model: null,
  effort: null,
  nativeWebDenials: [],
  toolsOff: true,
  mcpInventory: [],
  enforcement: 'verified',
} as never;
const toolsOf = (coverage: string, tools: Record<string, number> = {}) =>
  ({
    source: 'stream',
    coverage,
    tools,
    mcp: [],
    subagents: [],
    skills: {} as never,
    agents: {} as never,
    loaded: {} as never,
  }) as never;
function outcome(over: Partial<SettledOutcome> = {}): SettledOutcome {
  return {
    transportPolicy: verifiedPolicy,
    toolUsage: toolsOf('full'),
    exitCode: 0,
    rawOutput: 'answer',
    errorMessage: null,
    tokenUsage: usage(),
    modelIdentity: {
      requested: MODEL,
      served: MODEL,
      billed: [],
      source: 'stream-json',
      match: 'exact',
    },
    evidence: evidence(),
    ...over,
  };
}
function ev(over: Partial<SettlementEvidence> = {}): SettlementEvidence {
  return {
    dispatchedAt: STAMP,
    endedAt: END,
    durationMs: 60_000,
    controllerLost: false,
    cancelRequested: false,
    outcome: outcome(),
    provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: row },
    requested: { model: MODEL, version: '2.1.0', effort: 'high' },
    effortDecision: { level: 'high', source: 'step' },
    observedCliVersion: '2.1.0',
    secretRefused: false,
    artifact: { ref: null, preApplyHash: null, postApplyHash: null },
    touchedTests: [],
    postModelFailure: null,
    ...over,
  };
}
const withEvidence = (over: Partial<InvocationEvidence>, o: Partial<SettledOutcome> = {}) =>
  ev({ outcome: outcome({ evidence: evidence(over), ...o }) });
function check(r: RunResult): RunResult {
  expect(() => runResultSchema.parse(r)).not.toThrow();
  expect(() => assertSafeData(r)).not.toThrow();
  return r;
}
const unverified = { cleanup: { status: 'unknown' as const } };
const zero = (r: RunResult) =>
  r.admissionUsage !== undefined && (r.admissionUsage.tokens === 0 || r.admissionUsage.usd === 0);

describe('settlement table', () => {
  it('T871-G a zero row settles through the missing-price path', () => {
    const zeroRow = {
      ...row,
      rates: {
        inputRate: 0,
        outputRate: 0,
        cacheReadRate: 0,
        cacheWriteRate: 0,
        cacheWrite1hRate: 0,
      },
    };
    const input = ev();
    const result = settle({ ...input, provider: { ...input.provider, chosen: zeroRow } });
    expect(result).toEqual(settle({ ...input, provider: { ...input.provider, chosen: null } }));
    expect(result.cost).toMatchObject({
      cost: { source: 'none' },
      billableUsd: null,
      notionalUsd: null,
    });
  });
  const rows: [string, SettlementEvidence, string, 'zero' | 'absent' | 'present', string | null][] =
    [
      [
        '1 unsent cancel',
        ev({ dispatchedAt: null, cancelRequested: true, outcome: null, durationMs: null }),
        'cancelled',
        'zero',
        null,
      ],
      [
        '2 unsent other',
        ev({ dispatchedAt: null, outcome: null, durationMs: null }),
        'failed',
        'absent',
        null,
      ],
      [
        '3 controller lost',
        ev({ controllerLost: true, durationMs: null }),
        'unknown',
        'absent',
        STAMP,
      ],
      ['3 no outcome', ev({ outcome: null }), 'unknown', 'absent', STAMP],
      [
        '3 no evidence',
        ev({ outcome: outcome({ evidence: undefined }) }),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '3 deadline cleanup failed',
        withEvidence({
          termination: { cause: 'deadline', phase: 'after-create' },
          cleanup: { status: 'failed' },
        }),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '3 cause null',
        withEvidence({ termination: { cause: null, phase: 'after-create' } }),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '3 raw incomplete unverified exit',
        withEvidence({
          raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
          ...unverified,
        }),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '4 cancel verified',
        withEvidence(
          { termination: { cause: 'cancel', phase: 'after-create' } },
          { exitCode: 143 },
        ),
        'cancelled',
        'absent',
        STAMP,
      ],
      [
        '4b cancel raw incomplete',
        withEvidence(
          {
            termination: { cause: 'cancel', phase: 'after-create' },
            raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
          },
          { exitCode: null },
        ),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '5 deadline verified',
        withEvidence(
          { termination: { cause: 'deadline', phase: 'after-create' } },
          { exitCode: null },
        ),
        'timed_out',
        'absent',
        STAMP,
      ],
      [
        '5b deadline unverified',
        withEvidence(
          { termination: { cause: 'deadline', phase: 'after-create' }, ...unverified },
          { exitCode: null },
        ),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '6 overflow verified',
        withEvidence(
          {
            termination: { cause: 'overflow', phase: 'after-create' },
            raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
          },
          { exitCode: null },
        ),
        'failed',
        'absent',
        STAMP,
      ],
      [
        '6 overflow unverified',
        withEvidence(
          {
            termination: { cause: 'overflow', phase: 'after-create' },
            raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
            ...unverified,
          },
          { exitCode: null },
        ),
        'unknown',
        'absent',
        STAMP,
      ],
      [
        '8 transport refusal',
        ev({
          outcome: outcome({
            exitCode: null,
            rawOutput: '',
            errorMessage: 'x',
            tokenUsage: undefined,
            transportPolicyRefusal: { code: 'mcp-not-empty', capability: null },
            evidence: evidence({ termination: { cause: null, phase: 'before-create' } }),
          }),
        }),
        'failed',
        'absent',
        STAMP,
      ],
      ['9 success', ev(), 'succeeded', 'present', STAMP],
      [
        '10 nonzero exit',
        ev({ outcome: outcome({ exitCode: 2, errorMessage: 'boom' }) }),
        'failed',
        'present',
        STAMP,
      ],
    ];
  for (const [name, e, outcomeName, usageKind, startedAt] of rows) {
    it(`row ${name}`, () => {
      const r = check(settle(e));
      expect(r.outcome).toBe(outcomeName);
      expect(r.startedAt).toBe(startedAt);
      expect(r.endedAt).toBe(END);
      if (usageKind === 'zero') expect(r.admissionUsage).toEqual({ tokens: 0, usd: 0 });
      else if (usageKind === 'absent') expect(r.admissionUsage).toBeUndefined();
      else expect(r.admissionUsage).toBeDefined();
    });
  }
  it('first match wins: unsent cancel beats a present outcome', () => {
    const r = settle(ev({ dispatchedAt: null, cancelRequested: true }));
    expect(r.outcome).toBe('cancelled');
    expect(r.admissionUsage).toEqual({ tokens: 0, usd: 0 });
  });
  it('row 8 carries transport_refused and fails with absent usage', () => {
    const r = settle(rows.find((x) => x[0] === '8 transport refusal')![1]);
    expect(r.exclusions).toContain('transport_refused');
  });
  it('row 6 carries output_overflow', () => {
    const r = settle(rows.find((x) => x[0] === '6 overflow verified')![1]);
    expect(r.exclusions).toEqual(['output_overflow']);
  });
  it('row 3 cleanup failed adds environment_unverifiable, unknown cleanup does not', () => {
    expect(settle(rows.find((x) => x[0] === '3 deadline cleanup failed')![1]).exclusions).toEqual([
      'environment_unverifiable',
    ]);
    expect(settle(rows.find((x) => x[0] === '5b deadline unverified')![1]).exclusions).toEqual([]);
  });
  it('row 11 keeps outcome and usage and adds the failure exclusion', () => {
    const plain = settle(ev());
    for (const [kind, code] of [
      ['apply', 'apply_failed'],
      ['verifier', 'verifier_failed'],
    ] as const) {
      const r = check(settle(ev({ postModelFailure: kind })));
      expect(r.outcome).toBe('succeeded');
      expect(r.admissionUsage).toEqual(plain.admissionUsage);
      expect(r.exclusions).toEqual([code]);
    }
  });
});

describe('admission usage', () => {
  it('the unsent cancellation is the only zero; the same evidence with a stamp has none', () => {
    const unsent = ev({
      dispatchedAt: null,
      cancelRequested: true,
      outcome: null,
      durationMs: null,
    });
    expect(zero(settle(unsent))).toBe(true);
    const stamped = ev({ ...unsent, dispatchedAt: STAMP, durationMs: null });
    const r = check(settle(stamped));
    expect(zero(r)).toBe(false);
    expect(r.outcome).toBe('unknown');
  });
  it('no outcome other than an unsent cancellation ever carries a zero', () => {
    for (const [, e] of [
      ['a', ev()],
      [
        'b',
        ev({
          outcome: outcome({
            exitCode: 1,
            errorMessage: 'e',
            tokenUsage: usage({
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            }),
          }),
        }),
      ],
      [
        'c',
        ev({
          outcome: outcome({
            tokenUsage: usage({
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            }),
          }),
        }),
      ],
      ['d', withEvidence({ termination: { cause: 'cancel', phase: 'after-create' } })],
      ['e', withEvidence({ termination: { cause: 'deadline', phase: 'after-create' } })],
    ] as const) {
      const r = check(settle(e));
      expect(zero(r)).toBe(false);
    }
  });
  it('metered api_key claude-code: positive tokens and usd', () => {
    const r = check(settle(ev()));
    expect(r.admissionUsage!.tokens).toBe(165);
    expect(r.admissionUsage!.usd!).toBeGreaterThan(0);
  });
  it('subscription: tokens positive, usd null, notional stays in cost', () => {
    const r = check(
      settle(
        ev({
          provider: { name: 'claude-code', authMode: 'subscription', cacheTtl: '5m', chosen: row },
        }),
      ),
    );
    expect(r.admissionUsage).toEqual({ tokens: 165, usd: null });
    expect(r.cost).not.toBeNull();
  });
  it('ollama cloud model under api_key: usd null', () => {
    const r = check(
      settle(
        ev({
          provider: {
            name: 'ollama',
            authMode: 'api_key',
            cacheTtl: '5m',
            chosen: { ...row, provider: 'ollama', source: 'ollama' },
          },
          requested: { model: 'gpt-oss:120b-cloud', version: '2.1.0', effort: 'high' },
          outcome: outcome({
            modelIdentity: {
              requested: 'gpt-oss:120b-cloud',
              served: 'gpt-oss:120b-cloud',
              billed: [],
              source: 'stream-json',
              match: 'exact',
            },
            evidence: evidence({
              models: [{ channel: 'served', model: 'gpt-oss:120b-cloud', source: 'stream-json' }],
            }),
          }),
        }),
      ),
    );
    expect(r.admissionUsage!.usd).toBeNull();
  });
  it("source 'none' with costUsd 0 is null, never 0", () => {
    const r = check(
      settle(
        ev({
          provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: null },
        }),
      ),
    );
    expect(r.admissionUsage).toEqual({ tokens: 165, usd: null });
    expect((r.cost as { cost: { source: string } }).cost.source).toBe('none');
  });
  it('null outputTokens: tokens null, usage keeps the lower bound, no admission usage', () => {
    const r = check(
      settle(
        ev({
          outcome: outcome({
            exitCode: 137,
            errorMessage: 'killed',
            tokenUsage: usage({ outputTokens: null }),
          }),
        }),
      ),
    );
    expect(r.outcome).toBe('failed');
    expect(r.admissionUsage).toBeUndefined();
    expect(
      (r.usage as { normalized: { totalTokens: number }; complete: boolean }).normalized
        .totalTokens,
    ).toBe(115);
    expect((r.usage as { complete: boolean }).complete).toBe(false);
  });
  it('tokens known with null usd keeps the token dimension', () => {
    const r = settle(
      ev({
        outcome: outcome({ tokenUsage: usage() }),
        provider: { name: 'claude-code', authMode: 'api_key', cacheTtl: '5m', chosen: null },
      }),
    );
    expect(r.admissionUsage).toEqual({ tokens: 165, usd: null });
  });
  it('codex inclusive cache is subtracted once', () => {
    const r = settle(
      ev({
        provider: { name: 'codex', authMode: 'subscription', cacheTtl: '5m', chosen: null },
        outcome: outcome({
          tokenUsage: usage({
            inputTokens: 100,
            cacheReadTokens: 40,
            cacheCreationTokens: 0,
            outputTokens: 10,
          }),
        }),
      }),
    );
    expect(r.admissionUsage!.tokens).toBe(110);
  });
  it('timed_out with partial usage omits admissionUsage but keeps usage', () => {
    const r = check(
      settle(
        withEvidence(
          { termination: { cause: 'deadline', phase: 'after-create' } },
          { exitCode: null, tokenUsage: usage({ outputTokens: null }) },
        ),
      ),
    );
    expect(r.outcome).toBe('timed_out');
    expect(r.admissionUsage).toBeUndefined();
    expect(r.usage).not.toBeNull();
  });
  it('unknown after a stamp: no zero and no usage field', () => {
    const r = check(settle(ev({ controllerLost: true, outcome: null, durationMs: null })));
    expect(r.admissionUsage).toBeUndefined();
    expect(r.usage).toBeNull();
    expect(r.durationMs).toBeNull();
  });
  it('a computed zero in both dimensions is omitted, not stored', () => {
    const r = settle(
      ev({
        outcome: outcome({
          tokenUsage: usage({
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          }),
        }),
      }),
    );
    expect(r.admissionUsage).toBeUndefined();
  });
});

describe('structural keys', () => {
  it('exit null with cause exit is failed on structure, not classified by the exit code', () => {
    const r = check(settle(ev({ outcome: outcome({ exitCode: null, errorMessage: 'x' }) })));
    expect(r.outcome).toBe('failed');
    expect(r.exclusions).toEqual([]);
  });
  it('error message text never changes the result, only its presence does', () => {
    const a = settle(
      ev({ outcome: outcome({ exitCode: 1, errorMessage: 'rate limit 429 terminated' }) }),
    );
    const b = settle(
      ev({ outcome: outcome({ exitCode: 1, errorMessage: 'completely different words' }) }),
    );
    expect(a).toEqual(b);
    const ok = settle(ev({ outcome: outcome({ errorMessage: '' }) }));
    expect(ok.outcome).toBe('failed');
  });
  it('exit 0 without a result usage settles failed with environment_unverifiable', () => {
    for (const o of [
      outcome({ tokenUsage: null }),
      outcome({ tokenUsage: usage({ outputTokens: null }) }),
      outcome({ rawOutput: '  ' }),
      outcome({ streamErrorCode: 'x' }),
      outcome({ codexAppServer: { failure: 'protocol' as never, binaryVersion: null } }),
    ]) {
      const r = check(settle(ev({ outcome: o })));
      expect(r.outcome).toBe('failed');
      expect(r.exclusions).toContain('environment_unverifiable');
    }
  });
  it('startedAt, endedAt and durationMs come from the evidence', () => {
    const r = settle(ev({ durationMs: null }));
    expect(r.startedAt).toBe(STAMP);
    expect(r.endedAt).toBe(END);
    expect(r.durationMs).toBeNull();
    expect(settle(ev({ durationMs: 1234 })).durationMs).toBe(1234);
  });
});

describe('exclusions', () => {
  const ids = (e: SettlementEvidence) => settle(e).exclusions;
  it('exports the fixed underscore spelling, frozen', () => {
    expect(Object.isFrozen(EXCLUSION_CODES)).toBe(true);
    expect([...EXCLUSION_CODES].sort()).toEqual(
      'apply_failed effort_dropped environment_unverifiable mixed_model output_overflow reroute secret_refused transport_refused verifier_failed version_mismatch web_used'
        .split(' ')
        .sort(),
    );
  });
  it('clean success has none', () => expect(ids(ev())).toEqual([]));
  it('version_mismatch from observed version or app-server binary', () => {
    expect(ids(ev({ observedCliVersion: '2.2.0' }))).toEqual(['version_mismatch']);
    expect(
      ids(ev({ outcome: outcome({ codexAppServer: { failure: null, binaryVersion: '9.9.9' } }) })),
    ).toEqual(['version_mismatch']);
    expect(ids(ev({ observedCliVersion: null }))).toEqual(['environment_unverifiable']);
    expect(
      ids(
        ev({
          observedCliVersion: null,
          requested: { model: MODEL, version: null, effort: 'high' },
        }),
      ),
    ).toEqual([]);
  });
  it('reroute from a differing served model or match differs', () => {
    expect(
      ids(
        withEvidence({
          models: [{ channel: 'served', model: 'other-model', source: 'stream-json' }],
        }),
      ),
    ).toContain('reroute');
    expect(
      ids(
        ev({
          outcome: outcome({
            modelIdentity: {
              requested: MODEL,
              served: MODEL,
              billed: [],
              source: 'stream-json',
              match: 'differs',
            },
          }),
        }),
      ),
    ).toContain('reroute');
  });
  it('mixed_model from more than one served model', () => {
    const r = ids(
      withEvidence({
        models: [
          { channel: 'served', model: MODEL, source: 'stream-json' },
          { channel: 'served', model: 'other-model', source: 'stream-json' },
        ],
      }),
    );
    expect(r).toEqual(['mixed_model', 'reroute']);
  });
  it('a billed side model alone is neither reroute nor mixed', () => {
    expect(
      ids(
        withEvidence({
          models: [
            { channel: 'served', model: MODEL, source: 'stream-json' },
            { channel: 'billed', model: 'haiku', source: 'stream-json' },
          ],
        }),
      ),
    ).toEqual([]);
  });
  it('effort_dropped', () => {
    expect(ids(ev({ effortDecision: { level: null, source: 'dropped' } }))).toEqual([
      'effort_dropped',
    ]);
  });
  it('web_used for native web tools only', () => {
    const tool = (tools: Record<string, number>) =>
      ev({
        outcome: outcome({
          toolUsage: {
            source: 'stream',
            coverage: 'full',
            tools,
            mcp: [],
            subagents: [],
            skills: {} as never,
            agents: {} as never,
            loaded: {} as never,
          } as never,
        }),
      });
    expect(ids(tool({ WebSearch: 1 }))).toEqual(['web_used']);
    expect(ids(tool({ web_search: 2 }))).toEqual(['web_used']);
    expect(ids(tool({ Bash: 3 }))).toEqual([]);
  });
  it('environment_unverifiable from an unverifiable transport policy', () => {
    const policy = {
      version: 1,
      transport: 'x',
      model: null,
      effort: null,
      nativeWebDenials: [],
      toolsOff: true,
      mcpInventory: [],
      enforcement: 'unverifiable',
    } as never;
    expect(ids(ev({ outcome: outcome({ transportPolicy: policy }) }))).toEqual([
      'environment_unverifiable',
    ]);
  });
  it('sorted and deduped', () => {
    const r = ids(
      ev({
        observedCliVersion: '0',
        effortDecision: { level: null, source: 'dropped' },
        postModelFailure: 'verifier',
      }),
    );
    expect(r).toEqual(['effort_dropped', 'verifier_failed', 'version_mismatch']);
  });
  it('an out-of-enum effort level becomes a null decision without an exclusion', () => {
    const r = check(settle(ev({ effortDecision: { level: 'minimal', source: 'step' } })));
    expect(r.effortDecision).toBeNull();
    expect(r.exclusions).toEqual([]);
    expect(check(settle(ev())).effortDecision).toEqual({ level: 'high', source: 'step' });
  });
});

describe('secrets and post-model stages', () => {
  const secret = 'ghp_' + randomBytes(18).toString('hex');
  const leaky = () =>
    ev({
      outcome: outcome({
        toolUsage: {
          source: 'stream',
          coverage: 'full',
          tools: { [`Read /work/${secret}`]: 1 },
          mcp: [],
          subagents: [],
          skills: {} as never,
          agents: {} as never,
          loaded: {} as never,
        } as never,
      }),
      artifact: {
        ref: `artifact:blob:sha256:${'a'.repeat(64)}`,
        preApplyHash: 'b'.repeat(64),
        postApplyHash: 'c'.repeat(64),
      },
      touchedTests: ['tests/a.test.ts'],
    });
  it('the unsafe result is detected', () => {
    expect(() => assertSafeData(settle(leaky()))).toThrow();
  });
  it('settleSafely falls back structurally and never carries the secret', () => {
    const r = check(settleSafely(leaky()));
    expect(r.outcome).toBe('succeeded');
    expect(r.usage).toBeNull();
    expect(r.cost).toBeNull();
    expect(r.tools).toBeNull();
    expect(r.artifactRef).toBeNull();
    expect(r.preApplyHash).toBeNull();
    expect(r.postApplyHash).toBeNull();
    expect(r.touchedTests).toEqual([]);
    expect(r.admissionUsage).toBeUndefined();
    expect(r.exclusions).toContain('secret_refused');
    expect(JSON.stringify(r)).not.toContain(secret);
  });
  it('settleSafely names the rule and the place, never the matched text', () => {
    const value = randomBytes(12).toString('hex');
    const tools = { toolUsage: { source: 'stream', tools: { password: value } } as never };
    const r = check(settleSafely(ev({ outcome: outcome(tools) })));
    expect(r).toMatchObject({
      secretRefusal: { rule: 'credential assignment', pointer: '/tools/tools/password' },
    });
    expect(JSON.stringify(r)).not.toContain(value);
    // A key that is itself the secret leaves no pointer to echo it.
    const keyed = check(settleSafely(leaky()));
    expect(keyed).toMatchObject({ secretRefusal: { rule: 'provider key' } });
    expect(keyed).not.toHaveProperty('secretRefusal.pointer');
  });
  it('settleSafely is identical to settle when nothing is refused', () => {
    expect(settleSafely(ev())).toEqual(settle(ev()));
  });
  it('apply failure after success keeps outcome and usage', () => {
    const r = settle(
      ev({
        postModelFailure: 'apply',
        artifact: { ref: null, preApplyHash: 'b'.repeat(64), postApplyHash: null },
      }),
    );
    expect(r.outcome).toBe('succeeded');
    expect(r.admissionUsage).toEqual({ tokens: 165, usd: expect.any(Number) });
    expect(r.preApplyHash).toBe('b'.repeat(64));
  });
});

describe('fix round 1 (C1 to C5)', () => {
  const dead = (
    cause: 'deadline' | 'cancel' | 'overflow',
    over: Partial<InvocationEvidence> = {},
  ) =>
    evidence({
      termination: { cause, phase: 'after-create' },
      models: [{ channel: 'served', model: 'other-model', source: 'stream-json' }],
      ...over,
    });
  const violating = (e: InvocationEvidence, exitCode: number | null = null) =>
    ev({
      outcome: outcome({ exitCode, evidence: e, toolUsage: toolsOf('full', { WebSearch: 1 }) }),
    });
  it('C1 deadline, cancel and overflow keep the outcome and record the violations', () => {
    const t = settle(violating(dead('deadline')));
    expect(t.outcome).toBe('timed_out');
    expect(t.exclusions).toEqual(['reroute', 'web_used']);
    const c = settle(violating(dead('cancel')));
    expect(c.outcome).toBe('cancelled');
    expect(c.exclusions).toEqual(['reroute', 'web_used']);
    const o = settle(
      violating(
        dead('overflow', {
          raw: { frames: [], retainedBytes: 0, observedBytes: 0, complete: false },
        }),
      ),
    );
    expect(o.outcome).toBe('failed');
    expect(o.exclusions).toEqual(['output_overflow', 'reroute', 'web_used']);
    expect(t.admissionUsage).toBeUndefined();
  });
  it('C1 an unknown row with evidence records them; a refusal does not', () => {
    const u = settle(violating(dead('deadline', unverified)));
    expect(u.outcome).toBe('unknown');
    expect(u.exclusions).toEqual(['reroute', 'web_used']);
    const refused = settle(
      ev({
        outcome: outcome({
          exitCode: null,
          transportPolicyRefusal: { code: 'mcp-not-empty', capability: null },
          evidence: evidence({
            termination: { cause: null, phase: 'before-create' },
            models: [{ channel: 'served', model: 'other-model', source: 'stream-json' }],
          }),
        }),
      }),
    );
    expect(refused.exclusions).toEqual(['transport_refused']);
  });
  it('C2a unsupported enforcement with partial or no telemetry is environment_unverifiable', () => {
    const exc = (policy: unknown, tools: unknown) =>
      settle(
        ev({ outcome: outcome({ transportPolicy: policy as never, toolUsage: tools as never }) }),
      ).exclusions;
    for (const t of [null, toolsOf('none'), toolsOf('partial')]) {
      expect(exc(undefined, t)).toEqual(['environment_unverifiable']);
    }
    expect(exc(undefined, toolsOf('full'))).toEqual([]);
    expect(exc(verifiedPolicy, null)).toEqual([]);
    expect(exc(verifiedPolicy, toolsOf('none'))).toEqual([]);
  });
  it('C2b a pinned version nobody observed is environment_unverifiable', () => {
    const r = settle(ev({ observedCliVersion: null }));
    expect(r.exclusions).toEqual(['environment_unverifiable']);
    const viaApp = settle(
      ev({
        observedCliVersion: null,
        outcome: outcome({ codexAppServer: { failure: null, binaryVersion: '2.1.0' } }),
      }),
    );
    expect(viaApp.exclusions).toEqual([]);
  });
  it('C3 an exit whose death is not proven settles unknown without admission usage', () => {
    for (const code of [2, 0]) {
      for (const cleanup of [{ cleanup: { status: 'unknown' as const } }, { cleanup: undefined }]) {
        const r = check(
          settle(withEvidence(cleanup, { exitCode: code, errorMessage: code ? 'x' : null })),
        );
        expect(r.outcome).toBe('unknown');
        expect(r.admissionUsage).toBeUndefined();
      }
    }
    const failures = check(
      settle(
        ev({ outcome: outcome({ evidence: evidence({ cleanupFailures: ['runtime-cleanup'] }) }) }),
      ),
    );
    expect(failures.outcome).toBe('unknown');
    expect(failures.exclusions).toContain('environment_unverifiable');
    expect(settle(ev({ outcome: outcome({ exitCode: 2, errorMessage: 'b' }) })).outcome).toBe(
      'failed',
    );
    expect(settle(ev()).outcome).toBe('succeeded');
  });
  it('C4 an end before the dispatch stamp is lifted to the stamp', () => {
    const behind = '2025-12-31T23:59:00.000Z';
    for (const e of [
      ev({ endedAt: behind }),
      ev({ endedAt: behind, controllerLost: true, outcome: null }),
    ]) {
      const r = check(settle(e));
      expect(r.endedAt).toBe(STAMP);
      expect(r.startedAt).toBe(STAMP);
    }
    expect(settleSafely(ev({ endedAt: behind })).endedAt).toBe(STAMP);
    expect(settle(ev({ dispatchedAt: null, outcome: null, endedAt: behind })).endedAt).toBe(behind);
  });
  it('C5 the Gemini web tool names settle web_used', () => {
    for (const name of ['google_web_search', 'web_fetch']) {
      const r = settle(ev({ outcome: outcome({ toolUsage: toolsOf('full', { [name]: 1 }) }) }));
      expect(r.exclusions).toEqual(['web_used']);
    }
  });
});

describe('fix round 2 (A1) outputRefused', () => {
  const full = () =>
    ev({
      outputRefused: true,
      artifact: {
        ref: `artifact:blob:sha256:${'a'.repeat(64)}`,
        preApplyHash: 'b'.repeat(64),
        postApplyHash: 'c'.repeat(64),
      },
      touchedTests: ['tests/a.test.ts'],
    });
  it('keeps the structural outcome and drops measurements and the artifact', () => {
    const r = check(settle(full()));
    expect(r.outcome).toBe('succeeded');
    expect(r.exclusions).toEqual(['output_overflow']);
    expect(r.usage).toBeNull();
    expect(r.cost).toBeNull();
    expect(r.tools).toBeNull();
    expect(r.artifactRef).toBeNull();
    expect(r.preApplyHash).toBeNull();
    expect(r.postApplyHash).toBeNull();
    expect(r.touchedTests).toEqual([]);
    expect(r.admissionUsage).toBeUndefined();
  });
  it('with secretRefused both exclusions are set, sorted', () => {
    const r = check(settle({ ...full(), secretRefused: true }));
    expect(r.exclusions).toEqual(['output_overflow', 'secret_refused']);
    expect(r.usage).toBeNull();
    expect(r.artifactRef).toBeNull();
  });
  it('an absent flag changes nothing', () => {
    expect(settle(ev({ outputRefused: false }))).toEqual(settle(ev()));
  });
});

describe('probed Antigravity settlement', () => {
  it.each(['1.5.32', '1.5.33', null])(
    'preserves fail-closed version settlement for %s',
    (version) => {
      const image = `sha256:${'a'.repeat(64)}`;
      const measured = {
        failure: version === null ? ('format_mismatch' as const) : null,
        outputBytes: version === null ? 0 : 7,
        durationMs: 1,
        cli: 'antigravity',
        executable: 'agy',
        image,
        version,
        exitCode: 0,
        outputSha256: 'a'.repeat(64),
      };
      const observedCliVersion = observedVersionWithProbe(Buffer.alloc(0), measured, image);
      const result = settle(
        ev({ requested: { model: MODEL, version: '1.5.32', effort: 'high' }, observedCliVersion }),
      );
      expect(result.exclusions.includes('environment_unverifiable')).toBe(version === null);
      expect(result.exclusions.includes('version_mismatch')).toBe(version === '1.5.33');
    },
  );
});

describe('T836 Antigravity served labels', () => {
  const id = 'gemini-4-neon-high';
  const label = 'Gemini Neon (High)';
  const price: LivePriceRow = {
    ...row,
    provider: 'antigravity',
    modelKey: id,
    source: 'manual',
    rates: {
      inputRate: 1,
      outputRate: 2,
      cacheReadRate: null,
      cacheWriteRate: null,
      cacheWrite1hRate: null,
    },
  };
  function agy(labels = [label], requested: string | null = id) {
    return ev({
      requested: { model: id, version: null, effort: null },
      provider: { name: 'antigravity', authMode: 'subscription', cacheTtl: '5m', chosen: price },
      outcome: outcome({
        modelIdentity: buildModelIdentity({
          specRequested: requested,
          antigravityLog: labels
            .map((model) => `selected model override to backend: label="${model}"`)
            .join('\n'),
        }),
        tokenUsage: usage({
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        }),
        evidence: evidence({
          models: labels.map((model) => ({ channel: 'label', model, source: 'antigravity-log' })),
        }),
      }),
    });
  }
  it('resolves the measured label without reroute, preserving raw evidence', () => {
    const input = agy();
    const raw = structuredClone(input.outcome!.evidence!.models);
    const result = settle(input);
    expect(result.exclusions).not.toContain('reroute');
    expect(result.servedModel).toBe(id);
    expect(input.outcome!.evidence!.models).toEqual(raw);
  });
  it('prices the measured label as non-billable notional', () => {
    expect(settle(agy()).cost).toMatchObject({
      cost: { modelKey: id, costUsd: 14, billable: false },
      billableUsd: null,
      notionalUsd: 14,
    });
  });
  it('keeps unmapped labels different and unpriced even beside an approved requested row', () => {
    const result = settle(agy(['Gemini Helium (High)']));
    expect(result.exclusions).toContain('reroute');
    expect(result.cost).toMatchObject({
      cost: { source: 'none' },
      billableUsd: null,
      notionalUsd: null,
    });
  });
  it('includes all label observations in mixed-model detection and leaves the total unpriced', () => {
    // Deliberately keep a mapped identity: independent label evidence must fence pricing too.
    const input = agy();
    input.outcome!.evidence!.models.push({
      channel: 'label',
      model: 'Gemini Helium (High)',
      source: 'antigravity-log',
    });
    const result = settle(input);
    expect(result.exclusions).toEqual(['mixed_model', 'reroute']);
    expect(result.cost).toMatchObject({
      cost: { source: 'none', priceRowId: null },
      billableUsd: null,
      notionalUsd: null,
    });
    expect(result.usage).not.toBeNull();
    expect(result.admissionUsage?.usd).toBeNull();
  });
  it('leaves a rerouted Antigravity total unpriced even when the approved row matches served', () => {
    const input = agy();
    input.requested.model = 'other-requested-model';
    const result = settle(input);
    expect(result.exclusions).toContain('reroute');
    expect(result.cost).toMatchObject({
      cost: { source: 'none' },
      billableUsd: null,
      notionalUsd: null,
    });
  });
  it('chains the current producer through settlement for mapped, unmapped, mixed, absent and unrequested labels', () => {
    const cases = [
      { labels: [label], requested: id, served: id, match: 'exact', exclusions: [], priced: true },
      {
        labels: ['Gemini Helium (High)'],
        requested: id,
        served: 'Gemini Helium (High)',
        match: 'differs',
        exclusions: ['reroute'],
        priced: false,
      },
      {
        labels: [label, 'Gemini Helium (High)'],
        requested: id,
        served: 'Gemini Helium (High)',
        match: 'differs',
        exclusions: ['mixed_model', 'reroute'],
        priced: false,
      },
      { labels: [], requested: id, served: null, match: 'unknown', exclusions: [], priced: true },
      {
        labels: [label],
        requested: null,
        served: id,
        match: 'unknown',
        exclusions: [],
        priced: true,
      },
    ];
    for (const c of cases) {
      const input = agy(c.labels, c.requested);
      expect(input.outcome!.modelIdentity).toMatchObject({
        requested: c.requested,
        served: c.served,
        match: c.match,
      });
      const result = check(settle(input));
      expect(result.servedModel).toBe(c.served);
      expect(result.exclusions).toEqual(c.exclusions);
      expect(result.cost).toMatchObject({
        cost: { source: c.priced ? 'manual' : 'none' },
        billableUsd: null,
        notionalUsd: c.priced ? 14 : null,
      });
    }
  });
  it('does not reroute a mapped label when the producer had no --model', () => {
    const input = agy([label], null);
    expect(input.outcome!.modelIdentity).toMatchObject({
      requested: null,
      served: id,
      match: 'unknown',
    });
    expect(settle(input).exclusions).not.toContain('reroute');
  });
});

it('an unknown Antigravity identity cannot match a verbatim request without label observations', () => {
  const label = 'Gemini Helium (High)';
  const input = ev({
    requested: { model: label, version: null, effort: null },
    provider: { name: 'antigravity', authMode: 'subscription', cacheTtl: '5m', chosen: null },
    outcome: outcome({
      modelIdentity: {
        requested: label,
        served: label,
        source: 'antigravity-log',
        match: 'unknown',
        billed: [],
      },
      evidence: evidence({ models: [] }),
    }),
  });
  expect(settle(input).exclusions).toContain('reroute');
});
