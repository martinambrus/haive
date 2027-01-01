import type { Database } from '@haive/database';
import {
  canonicalModelKey,
  resolveServedModel,
  type LivePriceRow,
  type CliProviderName,
} from '@haive/shared';
import {
  chooseLivePrice,
  loadFeedGate,
  loadLivePrices,
} from '../queues/cli-exec/invocation-cost.js';
import type { BenchPlan } from './bench-plan.js';
import { within } from './bounded-wait.js';
import { coversTokenPrice } from './plan-budget.js';
import { benchmarkModelKey, benchmarkPrice } from './pricing.js';

export type PriceRole = 'contestant' | 'calibration' | 'candidate';
export type PriceCheck =
  | { ok: true; price: { state: 'known' | 'unknown'; chosen: LivePriceRow | null } }
  | { ok: false; code: 'prices_unavailable' | 'envelope_invalid' };
export interface RunPricingDeps {
  loadFeedGate?: typeof loadFeedGate;
  loadLivePrices?: typeof loadLivePrices;
  checkMs?: number;
}

export function createRunPricing(db: Database, plan: BenchPlan, deps: RunPricingDeps = {}) {
  const runtime = plan.runtime!;
  const checkMs = deps.checkMs ?? 10_000;
  const approvals = new Map<PriceRole, { provider: string; keys: string[]; row: LivePriceRow }>();
  async function chosen(
    provider: string,
    model: string,
    role: PriceRole = 'contestant',
  ): Promise<LivePriceRow | null> {
    const approved = approvals.get(role);
    const key = canonicalModelKey(resolveServedModel(provider, model));
    return approved?.provider === provider && key !== null && approved.keys.includes(key)
      ? structuredClone(approved.row)
      : null;
  }
  async function lookup(provider: string, model: string | null): Promise<LivePriceRow | null> {
    const key = canonicalModelKey(resolveServedModel(provider, model));
    if (key === null) return null;
    let stopped = false;
    const result = await within(async () => {
      const gate = await (deps.loadFeedGate ?? loadFeedGate)(db, provider as CliProviderName);
      if (stopped) return null;
      const rows = await (deps.loadLivePrices ?? loadLivePrices)(
        db,
        provider as CliProviderName,
        key,
      );
      return benchmarkPrice(
        chooseLivePrice(
          rows.filter(
            (r) => r.modelKey === key && (r.provider === null || r.provider === provider),
          ),
          gate,
        ),
      );
    }, checkMs);
    stopped = true;
    return result.ok ? result.value : null;
  }
  async function check(role: PriceRole): Promise<PriceCheck> {
    approvals.delete(role);
    const contestant = role === 'contestant';
    const provider = contestant ? runtime.contestant.provider.name : runtime.judge.profile.adapter;
    const requested = contestant
      ? runtime.contestant.provider.model
      : runtime.judge.profile.requestedModel;
    const served = contestant ? runtime.contestant.servedModel : runtime.judge.profile.servedModel;
    const model = benchmarkModelKey(served, requested, null, provider);
    const row = await lookup(provider, model);
    const bounded =
      plan.admission.aggregate.usd !== null || (!contestant && plan.admission.judge.usd !== null);
    if (!bounded && !plan.admission.allowUnbounded.includes('usd'))
      return { ok: false, code: 'envelope_invalid' };
    const envelope = contestant
      ? plan.admission.contestantEnvelope
      : runtime.admission[`${role}Envelope`];
    const priceSets = row ? [row.rates, ...(row.rates.tiers ?? [])] : [];
    const required = priceSets.flatMap((r) => [r.inputRate, r.outputRate]);
    const rates = priceSets
      .flatMap((r) => [
        r.inputRate,
        r.outputRate,
        r.cacheReadRate,
        // settlement prices reported 5-minute and 1-hour writes apart, whatever the TTL asked for
        r.cacheWriteRate,
        r.cacheWrite1hRate,
      ])
      .filter((r): r is number => r !== null);
    const valid = (r: number | null) => r !== null && Number.isFinite(r) && r >= 0;
    const usable = required.length > 0 && required.every(valid) && rates.every(valid);
    if (bounded && !usable) return { ok: false, code: 'prices_unavailable' };
    if (
      bounded &&
      (envelope.tokens === null ||
        envelope.usd === null ||
        !coversTokenPrice(envelope.usd, envelope.tokens, Math.max(...(rates as number[]))))
    )
      return { ok: false, code: 'envelope_invalid' };
    if (usable && row && model !== null)
      approvals.set(role, {
        provider,
        keys: [model, benchmarkModelKey(null, requested, null, provider)].filter(
          (key): key is string => key !== null,
        ),
        row: structuredClone(row),
      });
    return {
      ok: true,
      price: { state: usable ? 'known' : 'unknown', chosen: usable ? row : null },
    };
  }
  return { db, chosen, check };
}
export type RunPricing = ReturnType<typeof createRunPricing>;
