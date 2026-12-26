import { normalizeCliArgsArray } from '../utils/shell-tokenize.js';
import { isCliVersionBelow } from './install-metadata.js';

/** The per-run lever an adapter actually implements. Null means no verified lever. */
export type AutoCompactLever =
  | { kind: 'env'; name: string }
  | { kind: 'env-percent'; name: string }
  | { kind: 'config-arg'; key: string };

export const GROK_AUTO_COMPACT: AutoCompactLever = {
  kind: 'env-percent',
  name: 'GROK_AUTO_COMPACT_THRESHOLD_PERCENT',
};

export const GROK_AUTO_COMPACT_VERIFIED_VERSION = '1.0.94';

export function isBelowGrokAutoCompactVerified(version: string): boolean {
  return isCliVersionBelow(version, GROK_AUTO_COMPACT_VERIFIED_VERSION);
}

export const ANTIGRAVITY_AUTO_COMPACT = {
  kind: 'env',
  name: 'AGY_CLI_AUTO_COMPACT_OVERRIDE',
} satisfies AutoCompactLever;

// agy has no model picker. Read the same stored flags for the form, shell and run.
export function antigravityModelArg(cliArgs: string[] | null): string | undefined {
  const args = normalizeCliArgsArray(cliArgs ?? []);
  let model: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--model' || arg === '-model') model = args[++i];
    else if (arg.startsWith('--model=') || arg.startsWith('-model='))
      model = arg.slice(arg.indexOf('=') + 1);
  }
  return model;
}

export const CLAUDE_FAMILY_AUTO_COMPACT = {
  kind: 'env',
  name: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
} satisfies AutoCompactLever;
export const CODEX_AUTO_COMPACT: AutoCompactLever = {
  kind: 'config-arg',
  key: 'model_auto_compact_token_limit',
};

/** Codex caps a configured limit at 90% of the NOMINAL window, but the window it reports is
 *  already 95% of nominal, so the cap is 90/95 of the reported figure. */
export function codexAutoCompactCeiling(reportedWindow: number): number {
  return Math.floor((reportedWindow * 90) / 95);
}

/** Read already-tokenized Codex argv. Repeated config keys use the last assignment.
 * Normalize provider textarea lines before calling; never tokenize a completed spec's prompt. */
export function configArgValue(args: readonly string[], key: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    let entry: string | undefined;
    if (arg === '-c' || arg === '--config') entry = args[++i];
    else if (arg.startsWith('--config=')) entry = arg.slice('--config='.length);
    else if (arg.startsWith('-c') && arg.length > 2) entry = arg.slice(2).replace(/^=/, '');
    if (entry === undefined) continue;
    const at = entry.indexOf('=');
    if (at >= 0 && entry.slice(0, at).trim() === key) value = entry.slice(at + 1).trim();
  }
  return value;
}

/** Largest observed pre_tokens, never a guess at the CLI's default threshold. */
export function observedCompactionTokens(
  compactions: readonly { events: readonly { preTokens: number | null }[] }[] | null | undefined,
): number | null {
  let peak = 0;
  for (const compaction of compactions ?? []) {
    for (const event of compaction.events) {
      if (typeof event.preTokens === 'number' && Number.isFinite(event.preTokens)) {
        peak = Math.max(peak, event.preTokens);
      }
    }
  }
  return peak > 0 ? peak : null;
}

export { normalizeCliArgsArray };
export { resolveContextWindow, resolveModelContextWindow } from './context-windows.js';
