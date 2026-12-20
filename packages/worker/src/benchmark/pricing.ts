import { canonicalModelKey, PRICE_RATE_KEYS, type LivePriceRow } from '@haive/shared';

export function benchmarkModelKey(
  servedModel: string | null | undefined,
  requestedModel: string | null | undefined,
  providerModel?: string | null,
): string | null {
  return canonicalModelKey(servedModel ?? requestedModel ?? providerModel ?? null);
}

export function benchmarkPrice(row: LivePriceRow | null): LivePriceRow | null {
  return row &&
    [row.rates, ...(row.rates.tiers ?? [])].some((rates) =>
      PRICE_RATE_KEYS.some((key) => {
        const rate = rates[key];
        return rate !== null && Number.isFinite(rate) && rate > 0;
      }),
    )
    ? row
    : null;
}
