import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LivePriceRow, ModelPriceRates } from '@haive/shared';
import type { BenchPlan } from '../src/benchmark/bench-plan.js';
import { createRunPricing } from '../src/benchmark/run-pricing.js';
import { coversTokenPrice } from '../src/benchmark/plan-budget.js';
import { settle } from '../src/benchmark/settlement.js';
import { okEvidence, MODEL } from './support/benchmark-bench-support.js';

afterEach(() => vi.useRealTimers());
const rates: ModelPriceRates = {
  inputRate: 0.00001,
  outputRate: 0.00002,
  cacheReadRate: 0.000001,
  cacheWriteRate: 0.00003,
  cacheWrite1hRate: 0.00004,
};
function world(unbounded = false) {
  const plan = {
    admission: {
      aggregate: { usd: unbounded ? null : 10 },
      judge: { usd: unbounded ? null : 5 },
      contestantEnvelope: { tokens: 100, usd: 1 },
      allowUnbounded: unbounded ? ['usd'] : [],
    },
    runtime: {
      contestant: {
        provider: { name: 'ollama', model: 'Model-A' },
        servedModel: 'Model-A',
        cacheTtl: '1h',
      },
      judge: {
        profile: { adapter: 'ollama', requestedModel: 'judge-a', servedModel: 'judge-a' },
      },
      admission: {
        calibrationEnvelope: { tokens: 100, usd: 1 },
        candidateEnvelope: { tokens: 100, usd: 1 },
      },
    },
  } as BenchPlan;
  const rows = vi.fn(
    async (_db: unknown, _provider: unknown, modelKey: string): Promise<LivePriceRow[]> => [
      {
        id: 'price-1',
        modelKey,
        provider: 'ollama',
        source: 'manual',
        effectiveFrom: new Date(0),
        rates: structuredClone(rates),
      },
    ],
  );
  const gate = vi.fn(async () => ({ autoUpdateEnabled: false, preferredFeed: null }));
  const pricing = createRunPricing({} as never, plan, {
    loadLivePrices: rows,
    loadFeedGate: gate,
    checkMs: 7,
  });
  return { plan, rows, gate, pricing };
}
describe('pre-send pricing and envelopes', () => {
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'T871-G unbounded zero %s price remains unknown and unapproved',
    async (role) => {
      const w = world(true);
      const base = w.rows.getMockImplementation()!;
      w.rows.mockImplementation(async (...args) =>
        (await base(...args)).map((row) => ({
          ...row,
          rates: {
            inputRate: 0,
            outputRate: 0,
            cacheReadRate: 0,
            cacheWriteRate: 0,
            cacheWrite1hRate: 0,
          },
        })),
      );
      expect(await w.pricing.check(role)).toEqual({
        ok: true,
        price: { state: 'unknown', chosen: null },
      });
      expect(
        await w.pricing.chosen('ollama', role === 'contestant' ? 'model-a' : 'judge-a', role),
      ).toBeNull();
    },
  );

  it('T871-G refuses a selected zero manual row without falling through to a feed price', async () => {
    const w = world();
    w.gate.mockResolvedValue({ autoUpdateEnabled: true, preferredFeed: null });
    const base = w.rows.getMockImplementation()!;
    w.rows.mockImplementation(async (...args) => {
      const [row] = await base(...args);
      return [
        {
          ...row!,
          id: 'zero-manual',
          rates: {
            inputRate: 0,
            outputRate: 0,
            cacheReadRate: 0,
            cacheWriteRate: 0,
            cacheWrite1hRate: 0,
          },
        },
        { ...row!, id: 'positive-feed', source: 'litellm' },
      ];
    });
    expect(await w.pricing.check('contestant')).toEqual({ ok: false, code: 'prices_unavailable' });
  });

  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'T871-G zero %s price is refused under a finite cap',
    async (role) => {
      const w = world();
      const base = w.rows.getMockImplementation()!;
      w.rows.mockImplementation(async (...args) =>
        (await base(...args)).map((row) => ({
          ...row,
          rates: {
            inputRate: 0,
            outputRate: 0,
            cacheReadRate: 0,
            cacheWriteRate: 0,
            cacheWrite1hRate: 0,
          },
        })),
      );
      expect(await w.pricing.check(role)).toEqual({ ok: false, code: 'prices_unavailable' });
    },
  );
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'missing %s price is refused under a finite cap',
    async (role) => {
      const w = world();
      w.rows.mockResolvedValue([]);
      expect(await w.pricing.check(role)).toEqual({ ok: false, code: 'prices_unavailable' });
    },
  );
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'acknowledged unbounded %s USD records unknown rather than zero',
    async (role) => {
      const w = world(true);
      w.rows.mockResolvedValue([]);
      expect(await w.pricing.check(role)).toEqual({
        ok: true,
        price: { state: 'unknown', chosen: null },
      });
    },
  );
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'evidence keeps the %s approved row after the live feed changes',
    async (role) => {
      const w = world();
      const checked = await w.pricing.check(role);
      expect(checked.ok).toBe(true);
      const model = role === 'contestant' ? 'model-a' : 'judge-a';
      const calls = w.rows.mock.calls.length;
      w.rows.mockResolvedValue([]);
      const chosen = await w.pricing.chosen('ollama', model, role);
      expect(chosen?.id).toBe('price-1');
      expect(w.rows).toHaveBeenCalledTimes(calls);
      expect(await w.pricing.chosen('ollama', 'other-model', role)).toBeNull();
      expect(await w.pricing.chosen('gemini', model, role)).toBeNull();
      expect(w.rows).toHaveBeenCalledTimes(calls);
    },
  );
  describe.each(['contestant', 'calibration', 'candidate'] as const)(
    '%s model identity',
    (role) => {
      function identity(requested: string | null, served: string | null) {
        const w = world();
        if (role === 'contestant') {
          w.plan.runtime!.contestant.provider.model = requested;
          Object.assign(w.plan.runtime!.contestant, { servedModel: served });
        } else {
          Object.assign(w.plan.runtime!.judge.profile, {
            requestedModel: requested,
            servedModel: served,
          });
        }
        return w;
      }

      it('prices a pinned served model when the requested model is null', async () => {
        const w = identity(null, 'Served-Dated-ID');
        expect(await w.pricing.check(role)).toMatchObject({
          ok: true,
          price: { state: 'known', chosen: { modelKey: 'served-dated-id' } },
        });
        expect(w.rows).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          'ollama',
          'served-dated-id',
        );
        expect(await w.pricing.chosen('ollama', 'Served-Dated-ID', role)).toMatchObject({
          modelKey: 'served-dated-id',
        });
        expect(await w.pricing.chosen('ollama', 'unrelated-served', role)).toBeNull();
      });

      it('approves the served row for canonical served and requested evidence keys only', async () => {
        const w = identity('Requested-Alias', 'Served-Dated-ID');
        const base = w.rows.getMockImplementation()!;
        w.rows.mockImplementation(async (...args) =>
          (await base(...args)).map((row) => ({ ...row, id: args[2] + '-price' })),
        );
        const checked = await w.pricing.check(role);
        expect(checked).toMatchObject({
          ok: true,
          price: { chosen: { id: 'served-dated-id-price', modelKey: 'served-dated-id' } },
        });
        w.rows.mockResolvedValue([]);
        for (const key of [
          'Served-Dated-ID',
          'served-dated-id',
          'Requested-Alias',
          'requested-alias',
        ])
          expect(await w.pricing.chosen('ollama', key, role)).toEqual(
            checked.ok ? checked.price.chosen : null,
          );
        expect(await w.pricing.chosen('ollama', 'unrelated-served', role)).toBeNull();
        expect(await w.pricing.chosen('gemini', 'served-dated-id', role)).toBeNull();
        expect(w.rows).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          'ollama',
          'served-dated-id',
        );
      });

      it('refuses a missing served price even when the requested alias has a row', async () => {
        const w = identity('Requested-Alias', 'Served-Dated-ID');
        const base = w.rows.getMockImplementation()!;
        w.rows.mockImplementation(async (...args) =>
          args[2] === 'requested-alias' ? base(...args) : [],
        );
        expect(await w.pricing.check(role)).toEqual({ ok: false, code: 'prices_unavailable' });
        expect(await w.pricing.chosen('ollama', 'requested-alias', role)).toBeNull();
      });

      it('falls back to the requested model only when no served model is pinned', async () => {
        const w = identity('Requested-Alias', null);
        expect(await w.pricing.check(role)).toMatchObject({
          ok: true,
          price: { chosen: { modelKey: 'requested-alias' } },
        });
        expect(w.rows).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          'ollama',
          'requested-alias',
        );
        expect(await w.pricing.chosen('ollama', 'Requested-Alias', role)).toMatchObject({
          id: 'price-1',
        });
        expect(await w.pricing.chosen('ollama', 'unrelated-served', role)).toBeNull();
      });

      it('refuses under a finite cap when neither model is available', async () => {
        const w = identity(null, null);
        expect(await w.pricing.check(role)).toEqual({ ok: false, code: 'prices_unavailable' });
        expect(w.rows).not.toHaveBeenCalled();
        expect(await w.pricing.chosen('ollama', 'unrelated-served', role)).toBeNull();
      });
    },
  );
  it('keeps calibration and candidate approvals separate and copies their rates', async () => {
    const w = world();
    await w.pricing.check('calibration');
    const base = w.rows.getMockImplementation()!;
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((r) => ({ ...r, id: 'candidate-price' })),
    );
    await w.pricing.check('candidate');
    const calibration = await w.pricing.chosen('ollama', 'judge-a', 'calibration');
    expect(calibration?.id).toBe('price-1');
    expect((await w.pricing.chosen('ollama', 'judge-a', 'candidate'))?.id).toBe('candidate-price');
    calibration!.rates.inputRate = 999;
    expect((await w.pricing.chosen('ollama', 'judge-a', 'calibration'))?.rates.inputRate).toBe(
      rates.inputRate,
    );
    w.rows.mockResolvedValue([]);
    await w.pricing.check('calibration');
    expect(await w.pricing.chosen('ollama', 'judge-a', 'calibration')).toBeNull();
  });
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    '%s envelope covers both cache-write rates, whatever the cache TTL',
    async (role) => {
      const w = world();
      w.plan.runtime!.contestant.cacheTtl = '5m';
      // 100 tokens at the 5-minute rate fit 0.0035 USD; at the 1-hour rate settlement may charge, they do not.
      if (role === 'contestant') w.plan.admission.contestantEnvelope.usd = 0.0035;
      else w.plan.runtime!.admission[`${role}Envelope`].usd = 0.0035;
      expect(await w.pricing.check(role)).toEqual({ ok: false, code: 'envelope_invalid' });
      expect(
        await w.pricing.chosen('ollama', role === 'contestant' ? 'Model-A' : 'judge-a', role),
      ).toBeNull();
    },
  );
  it('unbounded USD without acknowledgement still refuses', async () => {
    const w = world(true);
    w.plan.admission.allowUnbounded = [];
    expect(await w.pricing.check('contestant')).toEqual({ ok: false, code: 'envelope_invalid' });
  });
  it('zero input and cache rates remain usable when the output rate is positive', async () => {
    const w = world();
    const base = w.rows.getMockImplementation()!;
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((r) => ({
        ...r,
        rates: {
          inputRate: 0,
          outputRate: 0.00002,
          cacheReadRate: 0,
          cacheWriteRate: 0,
          cacheWrite1hRate: 0,
        },
      })),
    );
    expect(await w.pricing.check('contestant')).toMatchObject({
      ok: true,
      price: { state: 'known', chosen: { id: 'price-1' } },
    });
  });
  it.each(['inputRate', 'outputRate'] as const)(
    'a missing %s is unknown, never a free bucket',
    async (key) => {
      const w = world();
      const base = w.rows.getMockImplementation()!;
      w.rows.mockImplementation(async (...args) =>
        (await base(...args)).map((r) => ({ ...r, rates: { ...r.rates, [key]: null } })),
      );
      expect(await w.pricing.check('contestant')).toEqual({
        ok: false,
        code: 'prices_unavailable',
      });
    },
  );
  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'accepts Ollama-shaped %s prices with unknown cache rates under a finite cap',
    async (role) => {
      const w = world();
      const base = w.rows.getMockImplementation()!;
      w.rows.mockImplementation(async (...args) =>
        (await base(...args)).map((r) => ({
          ...r,
          rates: {
            ...r.rates,
            cacheReadRate: null,
            cacheWriteRate: null,
            cacheWrite1hRate: null,
            tiers: [
              {
                ...rates,
                aboveTokens: 10,
                inclusive: false,
                cacheReadRate: null,
                cacheWriteRate: null,
                cacheWrite1hRate: null,
              },
            ],
          },
        })),
      );
      expect(await w.pricing.check(role)).toMatchObject({
        ok: true,
        price: { state: 'known', chosen: { id: 'price-1' } },
      });
    },
  );
  it.each(['inputRate', 'outputRate'] as const)(
    'refuses a missing tier %s under a finite cap',
    async (key) => {
      const w = world();
      const base = w.rows.getMockImplementation()!;
      w.rows.mockImplementation(async (...args) =>
        (await base(...args)).map((r) => ({
          ...r,
          rates: {
            ...r.rates,
            tiers: [{ ...rates, aboveTokens: 10, inclusive: false, [key]: null }],
          },
        })),
      );
      expect(await w.pricing.check('contestant')).toEqual({
        ok: false,
        code: 'prices_unavailable',
      });
    },
  );
  it('honors the feed switch and unsupported preferred rows without falling back', async () => {
    const w = world();
    const base = w.rows.getMockImplementation()!;
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((r) => ({ ...r, source: 'litellm' })),
    );
    expect(await w.pricing.check('contestant')).toEqual({ ok: false, code: 'prices_unavailable' });
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((r) => ({
        ...r,
        rates: { ...r.rates, pricingState: 'unsupported' },
      })),
    );
    expect(await w.pricing.check('contestant')).toEqual({ ok: false, code: 'prices_unavailable' });
  });
  it('checks tier rates as well as base rates against the envelope', async () => {
    const w = world();
    const base = w.rows.getMockImplementation()!;
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((r) => ({
        ...r,
        rates: {
          ...r.rates,
          tiers: [{ ...rates, aboveTokens: 10, inclusive: false, outputRate: 1 }],
        },
      })),
    );
    expect(await w.pricing.check('candidate')).toEqual({ ok: false, code: 'envelope_invalid' });
  });
  it('bounds a hanging feed read and does not issue the subsequent price query', async () => {
    const w = world();
    w.gate.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const result = w.pricing.check('candidate');
    await vi.advanceTimersByTimeAsync(8);
    expect(await result).toEqual({ ok: false, code: 'prices_unavailable' });
    expect(w.rows).not.toHaveBeenCalled();
  });
  it('does not continue lookup after a timed-out feed eventually resolves', async () => {
    const w = world();
    let resolve!: (value: { autoUpdateEnabled: boolean; preferredFeed: null }) => void;
    w.gate.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    vi.useFakeTimers();
    const result = w.pricing.check('candidate');
    await vi.advanceTimersByTimeAsync(8);
    await result;
    resolve({ autoUpdateEnabled: false, preferredFeed: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.rows).not.toHaveBeenCalled();
  });
  it('compares decimal products exactly at the envelope boundary', () => {
    expect(coversTokenPrice(0.3, 3, 0.1)).toBe(true);
    expect(coversTokenPrice(0.2999999999999999, 3, 0.1)).toBe(false);
  });
  it('missing prices retain null billable/notional USD and admission exposure at settlement', () => {
    const e = okEvidence();
    const result = settle({
      dispatchedAt: new Date(0).toISOString(),
      endedAt: new Date(1).toISOString(),
      durationMs: 1,
      controllerLost: false,
      cancelRequested: false,
      outcome: e.outcome,
      provider: { name: 'ollama', authMode: 'api_key', cacheTtl: '5m', chosen: null },
      requested: { model: MODEL, version: null, effort: null },
      effortDecision: null,
      observedCliVersion: null,
      secretRefused: false,
      artifact: { ref: null, preApplyHash: null, postApplyHash: null },
      touchedTests: [],
      postModelFailure: null,
    });
    expect(result.cost).toMatchObject({
      billableUsd: null,
      notionalUsd: null,
      cost: { source: 'none' },
    });
    expect(result.admissionUsage!.usd).toBeNull();
  });
});

it('T836 approves the measured Antigravity key, keeps unknown labels unapproved and provider scope intact', async () => {
  const w = world();
  w.plan.runtime!.contestant.provider.name = 'antigravity';
  w.plan.runtime!.contestant.provider.model = 'gemini-4-neon-high';
  w.plan.runtime!.contestant.servedModel = 'Gemini Neon (High)';
  w.rows.mockImplementation(async (_db, provider, modelKey) => [
    {
      id: 'agy-price',
      provider: provider as 'antigravity',
      modelKey,
      source: 'manual',
      effectiveFrom: new Date(0),
      rates,
    },
  ]);
  expect(await w.pricing.check('contestant')).toMatchObject({ ok: true });
  expect(w.rows).toHaveBeenCalledWith(expect.anything(), 'antigravity', 'gemini-4-neon-high');
  expect(await w.pricing.chosen('antigravity', 'Gemini Neon (High)')).toMatchObject({
    id: 'agy-price',
  });
  expect(await w.pricing.chosen('antigravity', 'Gemini Helium (High)')).toBeNull();
  expect(await w.pricing.chosen('gemini', 'Gemini Neon (High)')).toBeNull();
});
