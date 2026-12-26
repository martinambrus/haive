import { and, eq, isNull, ne } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  antigravityModelArg,
  codexAutoCompactCeiling,
  logger,
  resolveContextWindow,
} from '@haive/shared';

const log = logger.child({ module: 'step-context-usage' });

/**
 * Surface B: freeze the step's context-window usage at completion (display-only audit
 * trail pinned to the finished step's title row).
 *
 * Records the PEAK prompt-side tokens of any ONE model request over the step's live CLI
 * invocations (token_usage.peakPromptTokens) against the model's context window: the
 * OpenRouter catalog's figure, else the window the peak invocation's CLI reported
 * (token_usage.contextWindow), else the static table. When that invocation recorded a
 * percentage threshold (token_usage.autoCompactPercent, grok) the window is scaled once to
 * max(1, floor(window * percent / 100)). A codex configured limit is also held under codex's
 * own cap on the recorded window. The peak invocation identifies the provider and,
 * for Antigravity, the model it ran. When that invocation reported no per-request
 * figure the context columns stay null; the allowance stamps are still written.
 *
 * Best-effort: skips deterministic steps (the terminal transition already cleared the stamp)
 * and is called inside a .catch() at the finalize so it never fails a step. The write matches
 * the completion's endedAt as well as its status so a Retry or a later attempt wins.
 *
 * Returns the provider id whose allowance this step consumed (the peak invocation's),
 * or null for a deterministic step — the caller uses it to refresh the usage meters.
 */
export async function writeStepContextUsage(
  db: Database,
  stepId: string,
  endedAt: Date | null,
): Promise<string | null> {
  if (!endedAt) return null;
  const invs = await db
    .select({
      tokenUsage: schema.cliInvocations.tokenUsage,
      cliProviderId: schema.cliInvocations.cliProviderId,
      modelIdentity: schema.cliInvocations.modelIdentity,
    })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, stepId),
        isNull(schema.cliInvocations.supersededAt),
        ne(schema.cliInvocations.mode, 'agent_mining'),
      ),
    );

  // The stored totals are a SELECTION WEIGHT only (they name whose allowance the step used)
  // and are never shown.
  let weight = 0;
  let peak = 0;
  let peakProviderId: string | null = null;
  let peakModel: string | null = null;
  let peakWindow: number | null = null;
  let peakAutoCompactWindow: number | null = null;
  let peakAutoCompactPercent: number | null = null;
  for (const r of invs) {
    const tu = r.tokenUsage;
    if (!tu) continue;
    const reported =
      typeof tu.peakPromptTokens === 'number' && tu.peakPromptTokens > 0 ? tu.peakPromptTokens : 0;
    const prompt =
      reported > 0
        ? reported
        : (tu.inputTokens ?? 0) + (tu.cacheReadTokens ?? 0) + (tu.cacheCreationTokens ?? 0);
    if (prompt > weight) {
      weight = prompt;
      peak = reported;
      peakProviderId = r.cliProviderId;
      peakModel = r.modelIdentity?.served ?? r.modelIdentity?.requested ?? null;
      peakAutoCompactPercent =
        typeof tu.autoCompactPercent === 'number' &&
        Number.isInteger(tu.autoCompactPercent) &&
        tu.autoCompactPercent >= 1 &&
        tu.autoCompactPercent <= 100
          ? tu.autoCompactPercent
          : null;
      peakAutoCompactWindow =
        typeof tu.autoCompactWindow === 'number' &&
        Number.isFinite(tu.autoCompactWindow) &&
        tu.autoCompactWindow > 0
          ? tu.autoCompactWindow
          : null;
      peakWindow =
        typeof tu.contextWindow === 'number' &&
        Number.isFinite(tu.contextWindow) &&
        tu.contextWindow > 0
          ? tu.contextWindow
          : null;
    }
  }
  if (weight <= 0) return null; // deterministic step / no usable token data -> leave columns null

  let providerName: string | null = null;
  let model: string | null = null;
  let usageFiveHourPct: number | null = null;
  let usageSevenDayPct: number | null = null;
  let usageDailyPct: number | null = null;
  if (peakProviderId) {
    const p = await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, peakProviderId),
      columns: { name: true, model: true, cliArgs: true },
    });
    providerName = p?.name ?? null;
    model = p?.model ?? null;
    // agy takes --model from argv, and the stored arguments may have changed since dispatch.
    if (p?.name === 'antigravity') model = peakModel ?? antigravityModelArg(p.cliArgs) ?? model;
    // Historical allowance stamp: freeze the provider's subscription-window USED%
    // (5h / weekly / daily) as of this step's finish, from the latest poll snapshot.
    // Null unless usage tracking is connected and the last poll succeeded.
    const snap = await db.query.usageWindowSnapshots.findFirst({
      where: eq(schema.usageWindowSnapshots.providerId, peakProviderId),
      columns: { fiveHourPct: true, sevenDayPct: true, dailyPct: true, status: true },
    });
    if (snap && snap.status === 'ok') {
      usageFiveHourPct = snap.fiveHourPct ?? null;
      usageSevenDayPct = snap.sevenDayPct ?? null;
      usageDailyPct = snap.dailyPct ?? null;
    }
  }

  let windowSize: number | null = null;
  let leftPct: number | null = null;
  let contextTokens: number | null = null;
  if (peak > 0) {
    // The catalog is the provider's own figure for the exact routed model, so it outranks the
    // window the CLI recorded (the claude binary reports 200000 for ids it does not know).
    // Only the openrouter rows pay for the extra read; a miss falls through to the recorded window.
    let knownContextLength: number | null = null;
    if (providerName === 'openrouter' && model) {
      const cache = await db.query.openrouterModelCache.findFirst({
        where: eq(schema.openrouterModelCache.name, 'openrouter'),
        columns: { models: true },
      });
      knownContextLength = cache?.models.find((m) => m.id === model)?.contextLength ?? null;
    }
    windowSize = resolveContextWindow(
      providerName,
      model,
      knownContextLength !== null && knownContextLength > 0 ? knownContextLength : peakWindow,
    );
    if (peakAutoCompactPercent !== null) {
      windowSize = Math.max(1, Math.floor((windowSize * peakAutoCompactPercent) / 100));
    } else if (peakAutoCompactWindow !== null) {
      windowSize = Math.min(windowSize, peakAutoCompactWindow);
      if (providerName === 'codex' && peakWindow !== null)
        windowSize = Math.min(windowSize, codexAutoCompactCeiling(peakWindow));
    }
    contextTokens = peak;
    leftPct = Math.max(0, Math.min(100, 100 - Math.round((peak / windowSize) * 100)));
  }

  await db
    .update(schema.taskSteps)
    .set({
      contextTokens,
      contextWindowSize: windowSize,
      contextLeftPercent: leftPct,
      usageFiveHourPct,
      usageSevenDayPct,
      usageDailyPct,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.taskSteps.id, stepId),
        eq(schema.taskSteps.status, 'done'),
        eq(schema.taskSteps.endedAt, endedAt),
      ),
    );

  log.debug(
    { stepId, peak, windowSize, leftPct, usageFiveHourPct, usageSevenDayPct, usageDailyPct },
    'recorded step context + allowance usage',
  );
  return peakProviderId;
}
