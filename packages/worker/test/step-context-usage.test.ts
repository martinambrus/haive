import { describe, expect, it } from 'vitest';
import type { CliTokenUsage, ModelIdentity } from '@haive/shared';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { eq } from 'drizzle-orm';
import { writeStepContextUsage } from '../src/step-engine/step-context-usage.js';
import { createStreamJsonCollector } from '../src/queues/cli-exec-queue.js';

const FINISHED_AT = new Date('2026-10-24T12:00:00Z');

interface Inv {
  tokenUsage: CliTokenUsage | null;
  cliProviderId: string | null;
  modelIdentity?: Pick<ModelIdentity, 'served' | 'requested'> | null;
}

interface Snap {
  fiveHourPct: number | null;
  sevenDayPct: number | null;
  dailyPct: number | null;
  status: string;
}

function fakeDb(invs: Inv[], opts: { snapshot?: Snap; providerName?: string } = {}) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => invs }) }),
    update: () => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          updates.push(patch);
        },
      }),
    }),
    query: {
      cliProviders: {
        findFirst: async () => ({ name: opts.providerName ?? 'claude-code', model: null }),
      },
      usageWindowSnapshots: { findFirst: async () => opts.snapshot },
    },
  };
  return { db: db as unknown as Database, updates };
}

const usageOf = (i: number, o: number, r: number, w: number) => ({
  input_tokens: i,
  output_tokens: o,
  cache_read_input_tokens: r,
  cache_creation_input_tokens: w,
});

function collectorUsage(): CliTokenUsage {
  const c = createStreamJsonCollector();
  const events = [
    usageOf(10, 100, 50000, 30000),
    usageOf(8, 200, 85000, 15000),
    usageOf(6, 300, 110000, 10000),
  ].map((usage, i) => ({
    type: 'assistant',
    message: { id: `msg_${i}`, content: [{ type: 'text', text: 'x' }], usage },
  }));
  events.push({
    type: 'result',
    subtype: 'success',
    result: 'done',
    usage: usageOf(24, 600, 245000, 55000),
  } as never);
  for (const e of events) c.onChunk(JSON.stringify(e) + '\n');
  return c.getTokenUsage()!;
}

describe('writeStepContextUsage', () => {
  it('uses the collector peak, not the cumulative totals', async () => {
    const { db, updates } = fakeDb([{ tokenUsage: collectorUsage(), cliProviderId: 'p1' }]);
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBe('p1');
    expect(updates[0]).toMatchObject({
      contextTokens: 120006,
      contextWindowSize: 200000,
      contextLeftPercent: 40,
    });
  });

  const nullTriple = { contextTokens: null, contextWindowSize: null, contextLeftPercent: null };

  it('writes no context figure for a row without a peak, but keeps the allowance stamps', async () => {
    const { db, updates } = fakeDb(
      [
        {
          tokenUsage: {
            inputTokens: 5,
            outputTokens: 1,
            totalTokens: 1006,
            cacheReadTokens: 800,
            cacheCreationTokens: 200,
          },
          cliProviderId: 'p1',
        },
      ],
      { snapshot: { fiveHourPct: 40, sevenDayPct: 10, dailyPct: null, status: 'ok' } },
    );
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBe('p1');
    expect(updates[0]).toMatchObject({ ...nullTriple, usageFiveHourPct: 40, usageSevenDayPct: 10 });
  });

  it('writes no context figure for a codex-shaped row without a peak', async () => {
    const { db, updates } = fakeDb(
      [
        {
          tokenUsage: {
            inputTokens: 28526,
            outputTokens: 100,
            totalTokens: 28626,
            cacheReadTokens: 12000,
          },
          cliProviderId: 'p1',
        },
      ],
      { providerName: 'codex' },
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject(nullTriple);
  });

  it('shows no figure when the heaviest invocation reported no per-request prompt', async () => {
    const { db, updates } = fakeDb([
      {
        tokenUsage: { inputTokens: 900000, outputTokens: 1, totalTokens: 900001 },
        cliProviderId: 'A',
      },
      {
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 1,
          totalTokens: 101,
          peakPromptTokens: 90000,
        },
        cliProviderId: 'B',
      },
    ]);
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBe('A');
    expect(updates[0]).toMatchObject(nullTriple);
  });

  it('writes nothing for a deterministic step', async () => {
    const { db, updates } = fakeDb([
      { tokenUsage: null, cliProviderId: null },
      { tokenUsage: null, cliProviderId: null },
    ]);
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBeNull();
    expect(updates).toEqual([]);
  });

  it('picks the invocation with the largest peak and returns its provider', async () => {
    const { db, updates } = fakeDb([
      {
        tokenUsage: {
          inputTokens: 900000,
          outputTokens: 1,
          totalTokens: 900001,
          peakPromptTokens: 50000,
        },
        cliProviderId: 'A',
      },
      {
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 1,
          totalTokens: 101,
          peakPromptTokens: 90000,
        },
        cliProviderId: 'B',
      },
    ]);
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBe('B');
    expect(updates[0]).toMatchObject({ contextTokens: 90000 });
  });
});

describe('writeStepContextUsage window order', () => {
  function fakeDbFor(
    invs: Inv[],
    provider: { name: string; model: string | null; cliArgs?: string[] | null },
    catalog?: { id: string; contextLength: number }[],
  ) {
    const updates: Record<string, unknown>[] = [];
    const db = {
      select: () => ({ from: () => ({ where: async () => invs }) }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: async () => {
            updates.push(patch);
          },
        }),
      }),
      query: {
        cliProviders: { findFirst: async () => provider },
        usageWindowSnapshots: { findFirst: async () => undefined },
        openrouterModelCache: {
          findFirst: async () => (catalog ? { models: catalog } : undefined),
        },
      },
    };
    return { db: db as unknown as Database, updates };
  }

  const recorded = (peak: number, contextWindow?: number | null): CliTokenUsage =>
    ({
      inputTokens: 10,
      outputTokens: 1,
      totalTokens: 11,
      peakPromptTokens: peak,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }) as CliTokenUsage;
  const claude = { name: 'claude-code', model: null };

  it('uses the window the invocation recorded', async () => {
    const { db, updates } = fakeDbFor(
      [{ tokenUsage: recorded(383759, 1000000), cliProviderId: 'p1' }],
      claude,
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({
      contextTokens: 383759,
      contextWindowSize: 1000000,
      contextLeftPercent: 62,
    });
  });

  it('falls back to the static table when nothing was recorded', async () => {
    const { db, updates } = fakeDbFor(
      [{ tokenUsage: recorded(383759), cliProviderId: 'p1' }],
      claude,
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({ contextWindowSize: 200000 });
  });

  it.each([
    { served: 'Claude Sonnet', requested: 'gemini', cliArgs: ['--model', 'gemini'], model: null },
    { served: null, requested: 'claude-sonnet', cliArgs: ['--model', 'gemini'], model: null },
    { served: null, requested: null, cliArgs: ['--model=claude-sonnet'], model: 'gemini' },
    { served: null, requested: null, cliArgs: null, model: 'claude-sonnet' },
  ])(
    'resolves the Antigravity window for $served / $requested / $cliArgs / $model',
    async ({ served, requested, cliArgs, model }) => {
      const { db, updates } = fakeDbFor(
        [
          {
            tokenUsage: recorded(100000),
            cliProviderId: 'p1',
            modelIdentity: served || requested ? { served, requested } : null,
          },
          {
            tokenUsage: recorded(50000),
            cliProviderId: 'p1',
            modelIdentity: { served: 'Gemini 3.7 Flash (High)', requested: null },
          },
        ],
        { name: 'antigravity', model, cliArgs },
      );
      await writeStepContextUsage(db, 's1', FINISHED_AT);
      expect(updates[0]).toMatchObject({ contextWindowSize: 200000, contextLeftPercent: 50 });
    },
  );

  it('keeps the provider model for every other provider, whatever the run recorded', async () => {
    const { db, updates } = fakeDbFor(
      [
        {
          tokenUsage: recorded(100000),
          cliProviderId: 'p1',
          modelIdentity: { served: 'Gemini 3.7 Flash (High)', requested: 'gemini' },
        },
      ],
      claude,
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({ contextWindowSize: 200000 });
  });

  it('ignores a recorded window of 0 or -1', async () => {
    for (const bad of [0, -1]) {
      const { db, updates } = fakeDbFor(
        [{ tokenUsage: recorded(1000, bad), cliProviderId: 'p1' }],
        claude,
      );
      await writeStepContextUsage(db, 's1', FINISHED_AT);
      expect(updates[0], String(bad)).toMatchObject({ contextWindowSize: 200000 });
    }
  });

  it('prefers the OpenRouter catalog over a recorded window', async () => {
    const { db, updates } = fakeDbFor(
      [{ tokenUsage: recorded(1000, 1000000), cliProviderId: 'p1' }],
      { name: 'openrouter', model: 'vendor/small' },
      [{ id: 'vendor/small', contextLength: 64000 }],
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({ contextWindowSize: 64000 });
  });

  it('uses the recorded window when the OpenRouter model is not in the catalog', async () => {
    const { db, updates } = fakeDbFor(
      [{ tokenUsage: recorded(1000, 1000000), cliProviderId: 'p1' }],
      { name: 'openrouter', model: 'vendor/unlisted' },
      [{ id: 'vendor/small', contextLength: 64000 }],
    );
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({ contextWindowSize: 1000000 });
  });

  it('takes the window of the peak invocation and returns its provider', async () => {
    const { db, updates } = fakeDbFor(
      [
        { tokenUsage: recorded(50000, 200000), cliProviderId: 'A' },
        { tokenUsage: recorded(90000, 1000000), cliProviderId: 'B' },
      ],
      claude,
    );
    expect(await writeStepContextUsage(db, 's1', FINISHED_AT)).toBe('B');
    expect(updates[0]).toMatchObject({ contextTokens: 90000, contextWindowSize: 1000000 });
  });
});

describe('step usage stamp completion ownership', () => {
  const STEP = '00000000-0000-4000-8000-000000000001';
  const PROVIDER = '00000000-0000-4000-8000-000000000002';
  const stamp = {
    contextLeftPercent: 75,
    contextTokens: 50000,
    contextWindowSize: 200000,
    usageFiveHourPct: 25,
    usageSevenDayPct: 50,
    usageDailyPct: 75,
  };
  const emptyStamp = Object.fromEntries(Object.keys(stamp).map((key) => [key, null]));

  function setup() {
    const fake = createFakeDb({
      taskSteps: schema.taskSteps,
      cliInvocations: schema.cliInvocations,
      cliProviders: schema.cliProviders,
      usageWindowSnapshots: schema.usageWindowSnapshots,
    });
    fake.insert(schema.taskSteps, {
      id: STEP,
      status: 'done',
      endedAt: FINISHED_AT,
      ...emptyStamp,
    });
    fake.insert(schema.cliInvocations, {
      taskStepId: STEP,
      cliProviderId: PROVIDER,
      mode: 'cli',
      tokenUsage: { inputTokens: 50000, peakPromptTokens: 50000 },
    });
    fake.insert(schema.cliProviders, { id: PROVIDER, name: 'claude-code', model: null });
    fake.insert(schema.usageWindowSnapshots, {
      providerId: PROVIDER,
      status: 'ok',
      fiveHourPct: 25,
      sevenDayPct: 50,
      dailyPct: 75,
    });
    return { fake, db: fake.db as unknown as Database };
  }

  it('records all six measurements on the completion it was given', async () => {
    const { fake, db } = setup();
    await writeStepContextUsage(db, STEP, FINISHED_AT);
    expect(fake.rows(schema.taskSteps)[0]).toMatchObject(stamp);
  });

  it.each(['pending', 'running', 'waiting_form', 'waiting_cli', 'failed', 'skipped'])(
    'refuses %s even when endedAt still equals this completion',
    async (status) => {
      const { fake, db } = setup();
      const newer = { status, endedAt: FINISHED_AT, ...emptyStamp };
      fake.hooks.beforeUpdate = async () => {
        fake.hooks.beforeUpdate = null;
        await fake.db.update(schema.taskSteps).set(newer).where(eq(schema.taskSteps.id, STEP));
      };
      await writeStepContextUsage(db, STEP, FINISHED_AT);
      expect(fake.rows(schema.taskSteps)[0]).toMatchObject(newer);
    },
  );

  it.each(['pending', 'running', 'waiting_form', 'waiting_cli', 'done', 'failed', 'skipped'])(
    'cannot replace an attempt that moved to %s while the stamp was being collected',
    async (status) => {
      const { fake, db } = setup();
      const newer = {
        status,
        endedAt: status === 'done' ? new Date(FINISHED_AT.getTime() + 1000) : null,
        ...emptyStamp,
        ...(status === 'done' ? { contextLeftPercent: 90, usageFiveHourPct: 10 } : {}),
      };
      fake.hooks.beforeUpdate = async () => {
        fake.hooks.beforeUpdate = null;
        await fake.db.update(schema.taskSteps).set(newer).where(eq(schema.taskSteps.id, STEP));
      };
      await writeStepContextUsage(db, STEP, FINISHED_AT);
      expect(fake.rows(schema.taskSteps)[0]).toMatchObject(newer);
    },
  );
});

describe('auto-compact gauge denominator', () => {
  it.each([
    [400000, 400000, 25],
    [2000000, 1000000, 70],
  ])('uses min(model window, passed %s)', async (autoCompactWindow, windowSize, leftPct) => {
    const { db, updates } = fakeDb([
      {
        cliProviderId: 'p1',
        tokenUsage: {
          inputTokens: 300000,
          outputTokens: 1,
          totalTokens: 300001,
          peakPromptTokens: 300000,
          contextWindow: 1000000,
          autoCompactWindow,
        },
      },
    ]);
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({
      contextWindowSize: windowSize,
      contextLeftPercent: leftPct,
    });
  });
  it('does not invent a default compact threshold', async () => {
    const { db, updates } = fakeDb([
      {
        cliProviderId: 'p1',
        tokenUsage: {
          inputTokens: 300000,
          outputTokens: 1,
          totalTokens: 300001,
          peakPromptTokens: 300000,
          contextWindow: 1000000,
        },
      },
    ]);
    await writeStepContextUsage(db, 's1', FINISHED_AT);
    expect(updates[0]).toMatchObject({ contextWindowSize: 1000000, contextLeftPercent: 70 });
  });
});

describe('grok percentage gauge denominator', () => {
  it.each([
    [80, undefined, 204800, 50],
    [80, 320000, 256000, 60],
    [1, 101, 1, 0],
    [100, 256000, 256000, 60],
  ] as const)(
    'scales resolved window once for percent %s and window %s',
    async (autoCompactPercent, contextWindow, expected, left) => {
      const { db, updates } = fakeDb(
        [
          {
            cliProviderId: 'p',
            tokenUsage: {
              inputTokens: 102400,
              outputTokens: 1,
              totalTokens: 102401,
              peakPromptTokens: 102400,
              autoCompactPercent,
              ...(contextWindow ? { contextWindow } : {}),
            },
          },
        ],
        { providerName: 'grok' },
      );
      await writeStepContextUsage(db, 's', FINISHED_AT);
      expect(updates[0]).toMatchObject({ contextWindowSize: expected, contextLeftPercent: left });
    },
  );
  it('uses the selected invocation percentage only and retains missing-peak behavior', async () => {
    const { db, updates } = fakeDb(
      [
        {
          cliProviderId: 'a',
          tokenUsage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
            peakPromptTokens: 100,
            contextWindow: 256000,
            autoCompactPercent: 1,
          },
        },
        {
          cliProviderId: 'b',
          tokenUsage: {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
            peakPromptTokens: 102400,
            contextWindow: 256000,
            autoCompactPercent: 80,
          },
        },
      ],
      { providerName: 'grok' },
    );
    expect(await writeStepContextUsage(db, 's', FINISHED_AT)).toBe('b');
    expect(updates[0]).toMatchObject({ contextWindowSize: 204800, contextLeftPercent: 50 });
    const noPeak = fakeDb(
      [
        {
          cliProviderId: 'p',
          tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, autoCompactPercent: 80 },
        },
      ],
      { providerName: 'grok' },
    );
    await writeStepContextUsage(noPeak.db, 's', FINISHED_AT);
    expect(noPeak.updates[0]).toMatchObject({
      contextTokens: null,
      contextWindowSize: null,
      contextLeftPercent: null,
    });
  });
});

describe('codex auto-compact ceiling', () => {
  const run = async (providerName: string, extra: Partial<CliTokenUsage>) => {
    const { db, updates } = fakeDb(
      [
        {
          cliProviderId: 'p',
          tokenUsage: {
            inputTokens: 100000,
            outputTokens: 1,
            totalTokens: 100001,
            peakPromptTokens: 100000,
            ...extra,
          },
        },
      ],
      { providerName },
    );
    await writeStepContextUsage(db, 's', FINISHED_AT);
    return updates[0]?.contextWindowSize;
  };
  it.each([
    [1000000, 244800],
    [200000, 200000],
    [undefined, 258400],
  ])('clamps a configured codex limit %s to %s', async (autoCompactWindow, expected) => {
    expect(
      await run('codex', {
        contextWindow: 258400,
        ...(autoCompactWindow ? { autoCompactWindow } : {}),
      }),
    ).toBe(expected);
  });
  it('leaves other CLIs unclamped', async () => {
    expect(await run('claude-code', { contextWindow: 258400, autoCompactWindow: 250000 })).toBe(
      250000,
    );
  });
  it('does not clamp without a recorded window', async () => {
    expect(await run('codex', { autoCompactWindow: 150000 })).toBe(150000);
  });
});
