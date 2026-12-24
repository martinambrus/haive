import { createHash } from 'node:crypto';
import { schema } from '@haive/database';
import {
  GATE_REASON_MAX_CHARS,
  GATE_SIGNAL_NAMES,
  GATE_SIGNALS,
  readGateSignalMode,
  type GateSignal,
  type GateSignalMode,
} from '@haive/shared';
import { ReopenStepFormError, type StepContext } from '../../step-definition.js';
import type { TamperHistory } from './_check-tamper.js';
import { readTamperHistory } from './_check-tamper-store.js';
import { taskChangeFingerprint } from './_gate-house-rules.js';
import {
  loadVerificationFreshness,
  withOwnedStepPass,
  type VerificationFreshness,
} from './_verification-stamps.js';

export const GATE_OBSERVED_EVENT = 'verification.gate_observed';
export const OBSERVED_MAX_PATHS = 100;

export interface StandingSignal {
  signal: GateSignal;
  paths?: string[];
  checks?: string[];
  omitted?: number;
}
export interface GateEnforce {
  signals: GateSignal[];
  standing: StandingSignal[];
}

/** `freshness` holds the current round's entries only. Unknown does not stand. */
function staleStanding(freshness: VerificationFreshness[] = []): StandingSignal | null {
  const checks = freshness.filter((f) => f.state === 'stale').map((f) => f.stepId);
  return checks.length ? { signal: 'staleCheck', checks } : null;
}

function tamperStanding(
  history?: TamperHistory,
  maxPaths = OBSERVED_MAX_PATHS,
): StandingSignal | null {
  if (!history) return null;
  const stands =
    history.omittedFlags > 0 ||
    history.records.some((r) => r.flags.length || r.omitted > 0 || r.wouldRequireAcceptance);
  if (!stands) return null;
  const all = [...new Set(history.records.flatMap((r) => r.flags.map((f) => f.file)))];
  const paths = all.slice(0, maxPaths);
  const omitted =
    history.records.reduce((n, r) => n + r.omitted, history.omittedFlags) +
    (all.length - paths.length);
  return {
    signal: 'checkTamper',
    ...(paths.length ? { paths } : {}),
    ...(omitted > 0 ? { omitted } : {}),
  };
}

export function standingSignals(
  signals: readonly GateSignal[],
  freshness?: VerificationFreshness[],
  tamper?: TamperHistory,
  maxPaths?: number,
): StandingSignal[] {
  const found: Record<GateSignal, StandingSignal | null> = {
    checkTamper: tamperStanding(tamper, maxPaths),
    staleCheck: staleStanding(freshness),
  };
  return signals.flatMap((signal) => found[signal] ?? []);
}

/** Decision-time reads, which throw instead of answering "nothing stands". */
const STRICT_READ: Record<GateSignal, (ctx: StepContext) => Promise<StandingSignal | null>> = {
  checkTamper: async (ctx) => tamperStanding(await readTamperHistory(ctx.db, ctx.taskId)),
  staleCheck: async (ctx) => {
    const all = await loadVerificationFreshness(ctx, () => taskChangeFingerprint(ctx), {
      allRounds: true,
    });
    return staleStanding(all.filter((f) => f.round === (ctx.round ?? 0)));
  },
};

/** Names what stands by step id and count, never by repository path. */
export function describeStanding(standing: StandingSignal[]): string {
  return standing
    .map(({ signal, checks, paths, omitted }) => {
      const detail = checks
        ? checks.join(', ')
        : [
            `${paths?.length ?? 0} flagged paths`,
            ...(omitted ? [`${omitted} flags omitted`] : []),
          ].join(', ');
      return `${GATE_SIGNALS[signal].label} (${detail})`;
    })
    .join('; ');
}

export type GateDecision =
  | { kind: 'refused'; enforced: StandingSignal[] }
  | { kind: 'observed'; observed: StandingSignal[] }
  | {
      kind: 'accepted';
      observed: StandingSignal[];
      acceptedBlocks: { signal: GateSignal; reason: string }[];
    };

/** What an approval meets: `standing` under the given modes, answered by `rawReason`. */
export function decideGate(
  modes: Record<GateSignal, GateSignalMode>,
  standing: StandingSignal[],
  rawReason: unknown,
  maxReasonChars = GATE_REASON_MAX_CHARS,
): GateDecision {
  const observed = standing.filter((s) => modes[s.signal] === 'observe');
  const enforced = standing.filter((s) => modes[s.signal] === 'enforce');
  if (!enforced.length) return { kind: 'observed', observed };
  const reason = Array.from(typeof rawReason === 'string' ? rawReason.trim() : '')
    .slice(0, maxReasonChars)
    .join('');
  if (!reason) return { kind: 'refused', enforced };
  return {
    kind: 'accepted',
    observed,
    acceptedBlocks: enforced.map(({ signal }) => ({ signal, reason })),
  };
}

/** What an approval meets at this moment. Throws the form back while an enforced signal stands
 *  and no reason was given. */
export async function checkGateSignals(
  ctx: StepContext,
  rawReason: unknown,
): Promise<{
  observed: StandingSignal[];
  acceptedBlocks: { signal: GateSignal; reason: string }[];
}> {
  const modes = {} as Record<GateSignal, GateSignalMode>;
  const found: StandingSignal[] = [];
  for (const signal of GATE_SIGNAL_NAMES) {
    const mode = await readGateSignalMode(signal);
    modes[signal] = mode;
    if (mode === 'off') continue;
    try {
      const standing = await STRICT_READ[signal](ctx);
      if (standing) found.push(standing);
    } catch (err) {
      if (mode === 'enforce') throw err;
      ctx.logger.warn({ err, signal }, 'gate signal observation unavailable (non-fatal)');
    }
  }
  const decision = decideGate(modes, found, rawReason);
  if (decision.kind === 'refused') {
    throw new ReopenStepFormError(
      `Approving needs a written reason while these stand: ${describeStanding(decision.enforced)}.`,
      { notice: true, reuseFormValues: true },
    );
  }
  return {
    observed: decision.observed,
    acceptedBlocks: decision.kind === 'accepted' ? decision.acceptedBlocks : [],
  };
}

/** One event per step row and Retry generation, only from the pass that still owns the step.
 *  Best-effort. */
export async function recordGateObserved(
  ctx: StepContext,
  stepId: string,
  signals: StandingSignal[],
): Promise<void> {
  const round = ctx.round ?? 0;
  const rerunGeneration = ctx.rerunGeneration ?? 0;
  const hex = createHash('sha256')
    .update(JSON.stringify([GATE_OBSERVED_EVENT, ctx.taskStepId, rerunGeneration]))
    .digest('hex');
  try {
    await withOwnedStepPass(ctx, { stepId, round, rerunGeneration }, async (tx) => {
      await tx
        .insert(schema.taskEvents)
        .values({
          id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
          taskId: ctx.taskId,
          taskStepId: ctx.taskStepId,
          eventType: GATE_OBSERVED_EVENT,
          payload: { version: 1, stepId, round, signals },
        })
        .onConflictDoNothing();
    });
  } catch (err) {
    ctx.logger.warn({ err }, 'gate signal observation not recorded (non-fatal)');
  }
}
