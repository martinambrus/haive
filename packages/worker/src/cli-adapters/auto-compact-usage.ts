import { CLAUDE_FAMILY_AUTO_COMPACT, configArgValue, type CliTokenUsage } from '@haive/shared';
import type { CliCommandSpec } from './types.js';

/** Bare percentage points only; do not apply Claude's suffix/floor rules. */
function parseAutoCompactPercent(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : undefined;
}

/** Record only an explicit, parseable setting from the spec that actually ran.
 * Never reread today's provider or guess a CLI default. Raw overrides already won. */
export function withAutoCompactWindow(
  usage: CliTokenUsage | null,
  spec: CliCommandSpec,
): CliTokenUsage | null {
  if (!usage) return null;
  let value: number | undefined;
  const lever = spec.autoCompactLever;
  if (lever?.kind === 'env-percent') {
    const percent = parseAutoCompactPercent(spec.env[lever.name]);
    return percent === undefined ? usage : { ...usage, autoCompactPercent: percent };
  }
  if (lever?.kind === 'env') {
    const raw = spec.env[lever.name];
    const match = raw?.trim().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/i);
    if (match)
      value =
        Number(match[1]) *
        (match[2]?.toLowerCase() === 'm' ? 1000000 : match[2]?.toLowerCase() === 'k' ? 1000 : 1);
  } else if (lever?.kind === 'config-arg') {
    const raw = configArgValue(spec.args, lever.key);
    if (raw && /^\d[\d_]*$/.test(raw)) value = Number(raw.replaceAll('_', ''));
  }
  // Claude clamps a below-floor raw value; do not mistake it for the window in force.
  // Raw Codex and Antigravity overrides are independent of the form's Claude-derived floor.
  const minimum =
    lever?.kind === 'env' && lever.name === CLAUDE_FAMILY_AUTO_COMPACT.name ? 100000 : 1;
  return value !== undefined && Number.isSafeInteger(value) && value >= minimum
    ? { ...usage, autoCompactWindow: value }
    : usage;
}
