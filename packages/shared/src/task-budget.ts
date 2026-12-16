/** Pure decimal arithmetic: preserve every stored decimal place, never display-round
 * money before comparing it with a budget. PostgreSQL numeric arrives as text. */
function decimal(value: string): { units: bigint; scale: number } {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) throw new Error('Invalid nonnegative budget decimal');
  return { units: BigInt(match[1]! + (match[2] ?? '')), scale: match[2]?.length ?? 0 };
}

export function addBudgetUsd(...values: string[]): string {
  const parts = values.map(decimal);
  const scale = Math.max(0, ...parts.map((p) => p.scale));
  const units = parts.reduce((sum, p) => sum + p.units * 10n ** BigInt(scale - p.scale), 0n);
  if (scale === 0) return String(units);
  const digits = String(units).padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, '');
}

export interface TaskBudgetLimits {
  tokenLimit: number | null;
  costLimitUsd: string | null;
}
export type TaskBudgetBand = 0 | 50 | 75 | 90 | 100;

function band(used: bigint, limit: bigint): TaskBudgetBand {
  for (const threshold of [100, 90, 75, 50] as const) {
    if (used * 100n >= limit * BigInt(threshold)) return threshold;
  }
  return 0;
}

export function evaluateTaskBudget(
  limits: TaskBudgetLimits,
  usage: { totalTokens: number; costUsd: string; partial?: boolean },
): {
  tokenBand: TaskBudgetBand | null;
  costBand: TaskBudgetBand | null;
  exceeded: boolean;
  partial: boolean;
} {
  const tokensKnown = Number.isFinite(usage.totalTokens);
  const tokenBand =
    limits.tokenLimit === null || !tokensKnown
      ? null
      : band(BigInt(Math.ceil(usage.totalTokens)), BigInt(limits.tokenLimit));
  let costBand: TaskBudgetBand | null = null;
  if (limits.costLimitUsd !== null) {
    const used = decimal(usage.costUsd);
    const limit = decimal(limits.costLimitUsd);
    costBand = band(
      used.units * 10n ** BigInt(limit.scale),
      limit.units * 10n ** BigInt(used.scale),
    );
  }
  return {
    tokenBand,
    costBand,
    exceeded: tokenBand === 100 || costBand === 100,
    partial: (usage.partial ?? false) || !tokensKnown,
  };
}
