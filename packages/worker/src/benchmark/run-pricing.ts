import type { Database } from '@haive/database';
import { canonicalModelKey, type LivePriceRow, type CliProviderName } from '@haive/shared';
import {
  chooseLivePrice,
  costModelKey,
  loadFeedGate,
  loadLivePrices,
} from '../queues/cli-exec/invocation-cost.js';
import type { BenchPlan } from './bench-plan.js';
import { within } from './bounded-wait.js';
import { coversTokenPrice } from './plan-budget.js';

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
  const approvals = new Map<PriceRole, { provider: string; key: string; row: LivePriceRow }>();
  async function chosen(
    provider: string,
    model: string,
    role: PriceRole = 'contestant',
  ): Promise<LivePriceRow | null> {
    const approved = approvals.get(role);
    return approved?.provider === provider && approved.key === canonicalModelKey(model)
      ? structuredClone(approved.row)
      : null;
  }
  async function lookup(provider: string, model: string | null): Promise<LivePriceRow | null> {
    const key = canonicalModelKey(model);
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
      return chooseLivePrice(
        rows.filter((r) => r.modelKey === key && (r.provider === null || r.provider === provider)),
        gate,
      );
    }, checkMs);
    stopped = true;
    return result.ok ? result.value : null;
  }
  async function check(role: PriceRole): Promise<PriceCheck> {
    approvals.delete(role);
    const contestant = role === 'contestant';
    const provider = contestant ? runtime.contestant.provider.name : runtime.judge.profile.adapter;
    const model = costModelKey(
      null,
      contestant ? runtime.contestant.provider.model : runtime.judge.profile.servedModel,
    );
    const row = await lookup(provider, model);
    const bounded =
      plan.admission.aggregate.usd !== null || (!contestant && plan.admission.judge.usd !== null);
    if (!bounded && !plan.admission.allowUnbounded.includes('usd'))
      return { ok: false, code: 'envelope_invalid' };
    const envelope = contestant
      ? plan.admission.contestantEnvelope
      : runtime.admission[`${role}Envelope`];
    const ttl = contestant ? runtime.contestant.cacheTtl : '5m';
    const priceSets = row ? [row.rates, ...(row.rates.tiers ?? [])] : [];
    const required = priceSets.flatMap((r) => [r.inputRate, r.outputRate]);
    const rates = priceSets
      .flatMap((r) => [
        r.inputRate,
        r.outputRate,
        r.cacheReadRate,
        ttl === '1h' ? r.cacheWrite1hRate : r.cacheWriteRate,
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
      approvals.set(role, { provider, key: model, row: structuredClone(row) });
    return {
      ok: true,
      price: { state: usable ? 'known' : 'unknown', chosen: usable ? row : null },
    };
  }
  return { db, chosen, check };
}
export type RunPricing = ReturnType<typeof createRunPricing>;
