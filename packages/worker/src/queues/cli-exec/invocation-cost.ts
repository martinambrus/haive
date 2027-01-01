import { calculateInvocationCost } from './invocation-completion.js';
import { and, eq, isNull, or } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  CLI_PROVIDER_CATALOG,
  CONFIG_KEYS,
  canonicalModelKey,
  resolveServedModel,
  configService,
  pickLivePrice,
  rethrowIfConfigUnavailable,
  type CacheTtl,
  type CliProviderName,
  type CliTokenUsage,
  type InvocationCost,
  type LivePriceRow,
  type ModelIdentity,
  type PriceFeed,
  type RequestUsageCapture,
} from '@haive/shared';
import { log } from './_shared.js';

/** Resolve what one finished invocation cost.
 *
 *  Called from the cli-exec completion path beside token_usage and model_identity —
 *  the one place where the provider, its auth mode, the token buckets and the
 *  answering model are all in hand at once. Everything it returns is a SNAPSHOT: the
 *  rates it used are stored on the row, so a later vendor price change cannot restate
 *  what a finished task cost.
 *
 *  Returns null when there is nothing to record (no token usage at all), which is a
 *  different fact from a zero cost and is why the column is nullable. */
export async function resolveInvocationCost(
  db: Database,
  input: {
    cliProviderId: string | null;
    /** As `resolveProviderNameForPayload` returns it: a `string` that is a
     *  cli_provider_name in practice, narrowed here rather than cast, so a name this
     *  build does not know about yields no cost instead of a bad lookup. */
    providerName: string | null;
    tokenUsage: CliTokenUsage | null;
    modelIdentity: ModelIdentity | null;
    requestUsage?: RequestUsageCapture;
  },
): Promise<InvocationCost | null> {
  const { tokenUsage, modelIdentity } = input;
  const providerName =
    input.providerName && input.providerName in CLI_PROVIDER_CATALOG
      ? (input.providerName as CliProviderName)
      : null;
  if (!tokenUsage || !providerName) return null;

  const provider = input.cliProviderId
    ? await db.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, input.cliProviderId),
        columns: { authMode: true, model: true },
      })
    : null;
  // A provider row deleted mid-run leaves the invocation unattributable. Default to
  // subscription, the non-billable reading: inventing real dollars for a run whose
  // billing arrangement is unknown is the one error worth avoiding here.
  const authMode = provider?.authMode ?? 'subscription';

  // Which model to price. `served` is what actually answered and is preferred over
  // `requested`; the provider's configured model is the last resort, and the ONLY
  // channel codex has — it reports no model at all (see the ModelIdentity doc).
  const modelKey = costModelKey(modelIdentity, provider?.model, providerName);

  const cacheTtl = await resolveCacheTtl(providerName, authMode);
  const rawLabels = modelIdentity?.rawLabels ?? [];
  const resolvedLabels = rawLabels.map((label) => resolveServedModel(providerName, label));
  const ambiguousLabels =
    providerName === 'antigravity' &&
    (rawLabels.some((label, index) => resolvedLabels[index] === label) ||
      new Set(resolvedLabels).size > 1);
  const candidates =
    modelKey && !ambiguousLabels ? await loadLivePrices(db, providerName, modelKey) : [];
  const feedGate = await loadFeedGate(db, providerName);
  const chosen = chooseLivePrice(candidates, feedGate);

  return calculateInvocationCost({
    ...input,
    providerName,
    authMode,
    modelKey,
    cacheTtl,
    chosen,
  });
}

/** The model key to price: what answered, else what was asked, else the provider's configured model. */
export function costModelKey(
  modelIdentity: ModelIdentity | null | undefined,
  providerModel: string | null | undefined,
  providerName?: string | null,
): string | null {
  return canonicalModelKey(
    resolveServedModel(providerName, modelIdentity?.served) ??
      modelIdentity?.requested ??
      providerModel ??
      null,
  );
}

/** `auto_update_enabled = false` means this provider's rates are admin-owned, so its
 *  synced feed rows are ignored here even though they are still stored. Enforced at
 *  LOOKUP rather than only at sync time so flipping the toggle takes effect on the
 *  next invocation instead of at the next 12-hourly refresh. */
export function chooseLivePrice(
  candidates: LivePriceRow[],
  feedGate: { autoUpdateEnabled: boolean; preferredFeed: PriceFeed | null },
): LivePriceRow | null {
  const usable = feedGate.autoUpdateEnabled
    ? candidates
    : candidates.filter((row) => row.source === 'manual');
  return pickLivePrice(usable, feedGate.preferredFeed);
}

/** Live rates for this model: the provider's own rows plus any vendor-wide manual row
 *  (`provider IS NULL`). Ordering between them is `pickLivePrice`'s job, not the
 *  query's. */
export async function loadLivePrices(
  db: Database,
  providerName: CliProviderName,
  modelKey: string,
): Promise<LivePriceRow[]> {
  const rows = await db
    .select()
    .from(schema.cliModelPrices)
    .where(
      and(
        isNull(schema.cliModelPrices.effectiveTo),
        eq(schema.cliModelPrices.modelKey, modelKey),
        or(
          eq(schema.cliModelPrices.provider, providerName),
          isNull(schema.cliModelPrices.provider),
        ),
      ),
    );
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider as CliProviderName | null,
    modelKey: row.modelKey,
    source: row.source,
    rates: row.rates,
    effectiveFrom: row.effectiveFrom,
  }));
}

export async function loadFeedGate(
  db: Database,
  providerName: CliProviderName,
): Promise<{
  autoUpdateEnabled: boolean;
  preferredFeed: PriceFeed | null;
}> {
  const row = await db.query.cliPricingSync.findFirst({
    where: eq(schema.cliPricingSync.name, providerName),
    columns: { autoUpdateEnabled: true, preferredFeed: true },
  });
  // No row = the column default, i.e. enabled. A provider added by a migration later
  // than 0120 must price normally rather than silently going unpriced.
  return {
    autoUpdateEnabled: row?.autoUpdateEnabled ?? true,
    preferredFeed: row?.preferredFeed ?? null,
  };
}

/** Which cache TTL the run used, for the cache-WRITE rate (1h costs 2x base against
 *  5m's 1.25x, so this is not a rounding detail).
 *
 *  Read here rather than snapshotted at dispatch because the flag is a global config
 *  the dispatch path applies moments earlier in the same process (`exec-core.ts`), and
 *  `cli_invocations.env_vars` — the obvious place to have recorded it — is verified
 *  dead (never written, all-null). try/catch because configService is not backed in
 *  the unit environment, and a cost detail must never throw where a step would notice
 *  (same lesson as augmentPromptWithTerseness). */
/** Whether this invocation's cache writes were made under the 1-hour TTL REGARDLESS of
 *  `PROMPT_CACHING_1H`, and so must be priced at the 1h rate.
 *
 *  Anthropic gives SUBSCRIPTION auth the 1-hour prompt cache unconditionally. MEASURED on
 *  this install across 48 consecutive claude-code invocations 5-60 minutes apart: 95.3% of
 *  their prompt tokens were cache READS, which a 5-minute TTL cannot produce. The 5-minute
 *  write rate therefore describes a TTL those runs never used, understating the bucket by
 *  1.6x on claude-opus-5 (0.00000625 against 0.00001).
 *
 *  `PROMPT_CACHING_1H` never governed this and could not: it opts API-key / Bedrock /
 *  Vertex runs INTO the 1h TTL, a real behaviour change there and a no-op on subscription.
 *
 *  Keep the SCOPE in view before extending this. Subscription claude-code resolves
 *  `source: 'reported'` — the binary's own cost, which is accurate against real Anthropic —
 *  and that branch returns before any rate is applied, carrying `cacheTtl` as metadata
 *  only. MEASURED on this install: 2,387 rows reported against 17 computed, so the rate
 *  this chooses moves roughly $12 in total. What it mainly buys is that the recorded
 *  `cost.cacheTtl` stops claiming 5m for runs that had an hour — a field an admin page and
 *  any later analysis both read.
 *
 *  Scoped to `claude-code` because it is the ONLY provider that reports cache-creation
 *  tokens at all (MEASURED: 2,380 invocations, 168.9 M tokens, zero from every other
 *  provider), and because the claude-family wrappers point the same binary at endpoints
 *  with their own caching — Anthropic's TTL says nothing about z.ai or Ollama. */
export function subscriptionClaudeIsAlready1h(
  providerName: string | null,
  authMode: string | null,
): boolean {
  return providerName === 'claude-code' && authMode === 'subscription';
}

async function resolveCacheTtl(
  providerName: CliProviderName | null,
  authMode: string | null,
): Promise<CacheTtl> {
  if (subscriptionClaudeIsAlready1h(providerName, authMode)) return '1h';
  try {
    return (await configService.getBoolean(CONFIG_KEYS.PROMPT_CACHING_1H, false)) ? '1h' : '5m';
  } catch (err) {
    rethrowIfConfigUnavailable(err);
    log.debug({ err }, 'prompt-caching-1h config unavailable; pricing cache writes at 5m');
    return '5m';
  }
}
