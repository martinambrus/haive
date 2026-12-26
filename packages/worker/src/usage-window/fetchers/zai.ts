import { providerKeyDestinations } from '@haive/shared';
import { readForgeJson } from '@haive/shared/forge';
import {
  clampPct,
  errMsg,
  httpErrorOutcome,
  isWeeklyHorizon,
  isoOrNull,
  num,
  rec,
  type UsageFetcher,
  type UsageFetchOutcome,
  type UsageWindows,
} from '../types.js';

// VOLATILE — endpoints the official zai-coding-plugins `glm-plan-usage` script
// calls. Auth is the raw token with NO "Bearer " prefix.
const ZAI_DEFAULT_BASE = 'https://api.z.ai';
const ZAI_USAGE_PATH = '/api/monitor/usage/quota/limit';
// A quota reply holds only a few windows; 64 KiB leaves ample room for added fields.
const USAGE_BODY_MAX_BYTES = 64 * 1024;

/** The limits array, from whichever envelope this deployment returns.
 *
 *  Three shapes are accepted because z.ai has already moved it once: the array was
 *  returned bare, then under `data`, and now under `data.limits` — the last move silently
 *  emptied the parse and the meter read `unexpected response shape` while HTTP stayed 200.
 *  Unknown envelope yields `[]`, which the caller reports rather than drawing a zero. */
function limitsOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  const j = rec(json);
  if (Array.isArray(j?.['data'])) return j['data'] as unknown[];
  const limits = rec(j?.['data'])?.['limits'];
  return Array.isArray(limits) ? limits : [];
}

/** Parse `/api/monitor/usage/quota/limit`: every `TOKENS_LIMIT` item carries a
 *  `percentage` used-%. (A sibling `TIME_LIMIT` is a separate cap on non-token tools,
 *  not a usage window — excluded.)
 *
 *  z.ai now returns TWO token windows, not the single 5-hour one this parser was written
 *  against. Which is which is stated only by an undocumented `unit`/`number` integer pair
 *  (`unit:3,number:5` alongside `unit:6,number:1`), so the period is read from each item's
 *  own `nextResetTime` via isWeeklyHorizon instead — the same rule the codex parser uses.
 *  An item with no reset is the 5-hour window (z.ai omits the reset until the window
 *  opens). First item wins a slot, so a repeated period cannot flip the reading. */
export function parseZaiUsage(json: unknown, now: number = Date.now()): UsageWindows {
  const out: UsageWindows = {};
  for (const item of limitsOf(json)) {
    const r = rec(item);
    if (!r || r['type'] !== 'TOKENS_LIMIT') continue;
    const p = num(r['percentage']);
    if (p === undefined) continue;
    const resetsAt = isoOrNull(r['nextResetTime']);
    const slot = isWeeklyHorizon(resetsAt, now) ? 'sevenDay' : 'fiveHour';
    out[slot] ??= { usedPct: clampPct(p), resetsAt };
  }
  return out;
}

/** The origin of an http(s) URL; null for a blank or malformed value, which names no host. */
function httpOrigin(url: string | null | undefined): string | null {
  try {
    const { protocol, origin } = new URL(url ?? '');
    return protocol === 'http:' || protocol === 'https:' ? origin : null;
  } catch {
    return null;
  }
}

/** Where a zai row's usage is asked: the first variable the run reads that names a host, else the
 *  vendor's (a null base URL), as for a row whose endpoint values are all blank, which a run reads
 *  as unset. Null when that host is not one of the key's destinations, as for a row whose value is
 *  malformed: the vendor's does not stand in for it. */
export function zaiUsageTarget(
  env: Record<string, string> | null | undefined,
): { baseUrl: string | null } | null {
  const baseUrl =
    [env?.Z_AI_API_URL, env?.ANTHROPIC_BASE_URL].find((url) => httpOrigin(url) !== null) ?? null;
  const origin = httpOrigin(baseUrl ?? ZAI_DEFAULT_BASE)!;
  return providerKeyDestinations('zai', env).includes(origin) ? { baseUrl } : null;
}

export const fetchZaiUsage: UsageFetcher = async (token, ctx): Promise<UsageFetchOutcome> => {
  try {
    const base = ctx.baseUrl == null ? ZAI_DEFAULT_BASE : httpOrigin(ctx.baseUrl);
    if (!base) return { ok: false, rateLimited: false, error: 'base URL names no http(s) host' };
    const res = await (ctx.fetchImpl ?? fetch)(`${base}${ZAI_USAGE_PATH}`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      // Raw token, NO "Bearer " prefix (confirmed in the vendor plugin).
      headers: { Authorization: token, Accept: 'application/json' },
    });
    if (res.status === 429) return { ok: false, rateLimited: true, error: 'http 429' };
    if (!res.ok) return httpErrorOutcome(res.status);
    const windows = parseZaiUsage(await readForgeJson(res, USAGE_BODY_MAX_BYTES));
    // Either window alone is a usable reading — a plan may expose only the weekly one.
    if (!windows.fiveHour && !windows.sevenDay)
      return { ok: false, rateLimited: false, error: 'unexpected response shape' };
    return { ok: true, windows };
  } catch (err) {
    return { ok: false, rateLimited: false, error: errMsg(err) };
  }
};
