import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { schema, type DbTx } from '@haive/database';
import { taskWriteTarget, type StatusSummaryItem } from '@haive/shared';
import { TaskCancelledError } from '@haive/shared/step';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { stepRegistry } from '../../registry.js';
import { taskChangeFingerprint } from './_gate-house-rules.js';

export const VERIFICATION_TREE_EVENT = 'verification.tree';
export const VERIFICATION_STAMP_WRITE_TIMEOUT_MS = 5_000;
type Kind = 'verify' | 'tests' | 'review' | 'audit' | 'qa' | 'browser' | 'validation';
interface TreeRead {
  changeFingerprint: string | null;
  readAt: string;
}
interface Stamp extends TreeRead {
  version: 1;
  phase: 'read' | 'completed' | 'decision' | 'submit';
  stepId: string;
  round: number;
  rerunGeneration: number;
  iteration: number;
  decision?: 'approve' | 'reject';
  /** What the gate-3 submit that wrote a `submit` stamp did. */
  apply?: Gate3Apply;
  /** Tree before this check's work; changeFingerprint above is its completion tree. */
  preWork?: TreeRead;
}
export type Gate3Apply = 'commit' | 'refused' | 'skip' | 'picks' | 'approval_required';
export interface VerificationFreshness {
  stepId: string;
  state: 'fresh' | 'stale' | 'unknown' | 'changed_during_check';
  since: 'check' | 'decision';
  /** The round that recorded the tree; only with `allRounds`. */
  round?: number;
  /** Later writers are timeline context, not proof that one caused the difference. */
  laterWriters: string[];
}
const GATE2 = '09-gate-2-verify-approval';
const GATE3 = '10-gate-3-commit';
const warn = (ctx: StepContext, err: unknown) =>
  ctx?.logger?.warn?.({ err }, 'verification tree observation unavailable (non-fatal)');

/** A cancel is never an unread tree. */
function rethrowCancel(err: unknown): void {
  if (err instanceof TaskCancelledError) throw err;
}

async function readTree(
  ctx: StepContext,
  currentFingerprint: () => Promise<string | null> = () => taskChangeFingerprint(ctx),
): Promise<TreeRead> {
  const readAt = new Date().toISOString();
  try {
    return { changeFingerprint: await currentFingerprint(), readAt };
  } catch (err) {
    rethrowCancel(err);
    warn(ctx, err);
    return { changeFingerprint: null, readAt };
  }
}

/** Short, separately bounded transaction following the check-run precedent. Locks the step
 * before the task, and runs `write` only while this pass still owns both: a reset generation or
 * superseded epoch writes nothing. */
export async function withOwnedStepPass(
  ctx: StepContext,
  pass: { stepId: string; round: number; rerunGeneration: number },
  write: (tx: DbTx) => Promise<void>,
  statementTimeoutMs = VERIFICATION_STAMP_WRITE_TIMEOUT_MS,
): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`),
    );
    const [step] = await tx
      .select({ id: schema.taskSteps.id })
      .from(schema.taskSteps)
      .where(
        and(
          eq(schema.taskSteps.id, ctx.taskStepId),
          eq(schema.taskSteps.taskId, ctx.taskId),
          eq(schema.taskSteps.round, pass.round),
          eq(schema.taskSteps.stepId, pass.stepId),
          eq(schema.taskSteps.rerunGeneration, pass.rerunGeneration),
          inArray(schema.taskSteps.status, ['running', 'waiting_cli', 'waiting_form']),
        ),
      )
      .for('no key update');
    if (!step) return;
    const [task] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          taskWriteTarget(ctx.taskId, ctx.epoch == null ? undefined : { epoch: ctx.epoch }, true),
          eq(schema.tasks.userId, ctx.userId),
          eq(schema.tasks.currentStepId, pass.stepId),
          eq(schema.tasks.currentRound, ctx.round),
          isNull(schema.tasks.deadAt),
        ),
      )
      .for('share');
    if (!task) return;
    await write(tx);
  });
}

/** Observation only. */
async function record(ctx: StepContext, stamp: Stamp, statementTimeoutMs?: number): Promise<void> {
  try {
    await withOwnedStepPass(
      ctx,
      stamp,
      async (tx) => {
        if (stamp.phase === 'read') {
          const existing = await priorRead(ctx, stamp.stepId, stamp.iteration, tx);
          if (existing !== null) return;
        }
        await tx.insert(schema.taskEvents).values({
          taskId: ctx.taskId,
          taskStepId: ctx.taskStepId,
          eventType: VERIFICATION_TREE_EVENT,
          payload: { ...stamp },
        });
      },
      statementTimeoutMs,
    );
  } catch (err) {
    warn(ctx, err);
  }
}
function stamp(
  ctx: StepContext,
  stepId: string,
  iteration: number,
  phase: Stamp['phase'],
  read: TreeRead,
): Stamp {
  return {
    version: 1,
    stepId,
    round: ctx?.round ?? 0,
    rerunGeneration: ctx?.rerunGeneration ?? 0,
    iteration,
    phase,
    ...read,
  };
}
function parse(value: unknown): Stamp | null {
  if (!value || typeof value !== 'object') return null;
  const p = value as Stamp;
  return p.version === 1 &&
    ['read', 'completed', 'decision', 'submit'].includes(p.phase) &&
    Number.isInteger(p.round) &&
    Number.isInteger(p.rerunGeneration) &&
    Number.isInteger(p.iteration) &&
    (p.changeFingerprint === null || typeof p.changeFingerprint === 'string') &&
    typeof p.readAt === 'string' &&
    Number.isFinite(Date.parse(p.readAt))
    ? p
    : null;
}
async function readEvents(ctx: StepContext, db?: Pick<StepContext['db'], 'select'>) {
  return (db ?? ctx.db)
    .select({
      id: schema.taskEvents.id,
      taskStepId: schema.taskEvents.taskStepId,
      payload: schema.taskEvents.payload,
    })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, ctx.taskId),
        eq(schema.taskEvents.eventType, VERIFICATION_TREE_EVENT),
      ),
    )
    .orderBy(desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id));
}
export { readEvents as readVerificationEvents };
async function priorRead(
  ctx: StepContext,
  stepId: string,
  iteration: number,
  db?: Pick<StepContext['db'], 'select'>,
): Promise<TreeRead | null> {
  try {
    for (const e of await readEvents(ctx, db)) {
      const p = parse(e.payload);
      if (
        e.taskStepId === ctx.taskStepId &&
        p?.phase === 'read' &&
        p.stepId === stepId &&
        p.round === (ctx?.round ?? 0) &&
        p.rerunGeneration === (ctx?.rerunGeneration ?? 0) &&
        p.iteration === iteration
      )
        return { changeFingerprint: p.changeFingerprint, readAt: p.readAt };
    }
  } catch (err) {
    warn(ctx, err);
    return unknownRead();
  }
  return null;
}
const unknownRead = (): TreeRead => ({ changeFingerprint: null, readAt: new Date().toISOString() });

async function beginRead(
  ctx: StepContext,
  stepId: string,
  iteration: number,
  mining = false,
): Promise<void> {
  if ((await priorRead(ctx, stepId, iteration)) !== null) return;
  let read: TreeRead;
  try {
    // selectAgents also reconstructs prompts for partial retries/recovery. Never replace the
    // first wave's read with today's tree while reusing other seats' earlier results.
    const priorAgent = mining
      ? await ctx.db.query.taskStepAgentMinings.findFirst({
          where: eq(schema.taskStepAgentMinings.taskStepId, ctx.taskStepId),
          columns: { id: true },
        })
      : undefined;
    read = priorAgent ? unknownRead() : await readTree(ctx);
  } catch (err) {
    rethrowCancel(err);
    warn(ctx, err);
    read = unknownRead();
  }
  await record(ctx, stamp(ctx, stepId, iteration, 'read', read));
}
function ran(kind: Kind, output: unknown): boolean {
  const o = (output ?? {}) as Record<string, unknown>;
  switch (kind) {
    case 'verify':
      return ['test', 'lint', 'phpLint', 'typecheck', 'runtimeSmoke'].some(
        (k) => (o[k] as { ran?: boolean } | undefined)?.ran === true,
      );
    case 'tests':
      return (o.testRun as { ran?: boolean } | null)?.ran === true;
    case 'review':
      return o.reviewed === true;
    case 'audit':
      return o.audited === true;
    case 'qa':
      return o.ran === true;
    case 'browser':
      return o.ran === true && o.skipped !== true && o.source === 'tester';
    case 'validation':
      return o.source === 'validator';
  }
}

/** Bind the built-in check steps at their existing execution seams. Readers capture just
 * before dispatch, deterministic checks just before apply. A tester/fixer loop stamps only
 * tester results; its next tester captures the tree after the fixer. No routing hook changes. */
export function stampVerificationStep<D, O>(
  target: StepDefinition<D, O>,
  kind: Kind,
): StepDefinition<D, O> {
  const definition = { ...target };
  const stepId = definition.metadata.id;
  return Object.assign(target, {
    ...definition,
    ...(definition.llm && (kind === 'audit' || kind === 'browser' || kind === 'validation')
      ? {
          llm: {
            ...definition.llm,
            async prepare(args) {
              const prepared = await definition.llm!.prepare?.(args);
              if (prepared === false) return false;
              let iteration = args.iteration ?? 0;
              // The runner's prepare call omits iteration; the row is its durable loop cursor.
              const loops = kind === 'browser' || kind === 'validation';
              if (loops && args.iteration === undefined) {
                try {
                  const row = await args.ctx.db.query.taskSteps.findFirst({
                    where: eq(schema.taskSteps.id, args.ctx.taskStepId),
                    columns: { iterationCount: true },
                  });
                  iteration = row?.iterationCount ?? 0;
                } catch (err) {
                  warn(args.ctx, err);
                  return;
                }
              }
              if (loops && iteration % 2 !== 0) return;
              await beginRead(args.ctx, stepId, iteration);
            },
          },
        }
      : {}),
    ...(definition.agentMining && (kind === 'review' || kind === 'qa')
      ? {
          agentMining: {
            ...definition.agentMining,
            async selectAgents(args) {
              const agents = await definition.agentMining!.selectAgents(args);
              if (agents.length) await beginRead(args.ctx, stepId, 0, true);
              return agents;
            },
          },
        }
      : {}),
    async apply(ctx, args) {
      const iteration = args.iteration ?? 0;
      const read = kind === 'verify' || kind === 'tests' ? await readTree(ctx) : null;
      const output = await definition.apply(ctx, args);
      if (
        !ran(kind, output) ||
        (process.env.HAIVE_TEST_BYPASS_LLM === '1' && kind !== 'verify' && kind !== 'tests')
      )
        return output;
      const preWork = read ?? (await priorRead(ctx, stepId, iteration)) ?? unknownRead();
      // 08c and 07b already measured completion for their House rules output, independently of stamps.
      const measured = output as { peerInvocationId?: unknown; validatorInvocationId?: unknown };
      const completion =
        (kind === 'review' && measured.peerInvocationId) ||
        (kind === 'validation' && measured.validatorInvocationId)
          ? {
              changeFingerprint:
                (output as { changeFingerprint?: string }).changeFingerprint ?? null,
              readAt: new Date().toISOString(),
            }
          : await readTree(ctx);
      await record(ctx, { ...stamp(ctx, stepId, iteration, 'completed', completion), preWork });
      return output;
    },
  } satisfies StepDefinition<D, O>);
}

/** Capture the decision tree at apply, including a gate parked with a legacy form schema. */
export async function recordGate2Tree(
  ctx: StepContext,
  decision: 'approve' | 'reject',
  { statementTimeoutMs }: { statementTimeoutMs?: number } = {},
): Promise<void> {
  await record(
    ctx,
    { ...stamp(ctx, GATE2, 0, 'decision', await readTree(ctx)), decision },
    statementTimeoutMs,
  );
}

/** Submission observation only; never used to reopen, block or change a gate row. */
export async function recordGate3Tree(
  ctx: StepContext,
  apply: Gate3Apply,
  currentFingerprint?: () => Promise<string | null>,
): Promise<void> {
  const read = await readTree(ctx, currentFingerprint);
  ctx.throwIfCancelled(); // a Stop during the read must not go on to stage
  await record(ctx, { ...stamp(ctx, GATE3, 0, 'submit', read), apply });
}

/** Latest result per check in this round and its current Retry generation. Step output is
 * deliberately not consulted: explicit resets clear it. Skipped/unfinished rows attest nothing.
 * `allRounds` also takes older rounds' checks, reports each entry's round, and throws instead of
 * answering with an empty list, which a caller would read as "no evidence against". */
export async function loadVerificationFreshness(
  ctx: StepContext,
  currentFingerprint: () => Promise<string | null>,
  { withGate2 = false, allRounds = false }: { withGate2?: boolean; allRounds?: boolean } = {},
): Promise<VerificationFreshness[]> {
  try {
    const events = await readEvents(ctx);
    if (!events.length) return [];
    const rows = await ctx.db
      .select({
        id: schema.taskSteps.id,
        stepId: schema.taskSteps.stepId,
        round: schema.taskSteps.round,
        rerunGeneration: schema.taskSteps.rerunGeneration,
        status: schema.taskSteps.status,
        endedAt: schema.taskSteps.endedAt,
        runSeq: schema.taskSteps.runSeq,
      })
      .from(schema.taskSteps)
      .where(
        and(eq(schema.taskSteps.taskId, ctx.taskId), lte(schema.taskSteps.round, ctx?.round ?? 0)),
      );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const latest = new Map<string, { p: Stamp; row: (typeof rows)[number] }>();
    for (const e of events) {
      const p = parse(e.payload);
      if (
        !p ||
        p.round > (ctx?.round ?? 0) ||
        (p.phase !== 'completed' && p.phase !== 'decision') ||
        (!allRounds && p.phase === 'completed' && p.round !== (ctx?.round ?? 0)) ||
        (p.phase === 'decision' && !withGate2)
      )
        continue;
      const row = e.taskStepId ? byId.get(e.taskStepId) : undefined;
      const previous = latest.get(p.stepId)?.p;
      if (
        !row ||
        row.status !== 'done' ||
        row.stepId !== p.stepId ||
        row.rerunGeneration !== p.rerunGeneration ||
        (previous &&
          (previous.round > p.round ||
            (previous.round === p.round && previous.iteration >= p.iteration)))
      )
        continue;
      latest.set(p.stepId, { p, row });
    }
    if (!latest.size) return [];
    let now: string | null;
    try {
      now = await currentFingerprint();
    } catch (err) {
      rethrowCancel(err);
      // A tree that cannot be read answers null; a throw is a failed read, which a decision
      // must not take as "nothing stands".
      if (allRounds) throw err;
      warn(ctx, err);
      now = null;
    }
    return [...latest.values()].map(({ p, row }) => ({
      stepId: p.stepId,
      since: p.phase === 'decision' ? 'decision' : 'check',
      ...(allRounds ? { round: p.round } : {}),
      state:
        p.changeFingerprint === null || now === null
          ? 'unknown'
          : now !== p.changeFingerprint
            ? 'stale'
            : p.phase === 'completed' && p.preWork?.changeFingerprint == null
              ? 'unknown'
              : p.preWork?.changeFingerprint != null &&
                  p.preWork.changeFingerprint !== p.changeFingerprint
                ? 'changed_during_check'
                : 'fresh',
      laterWriters: rows
        .filter(
          (r) =>
            r.id !== row.id &&
            r.status === 'done' &&
            r.endedAt != null &&
            r.endedAt.getTime() >= Date.parse(p.readAt) &&
            stepRegistry.get(r.stepId)?.editsCodeOrTests === true,
        )
        .sort((a, b) => (a.runSeq ?? 0) - (b.runSeq ?? 0))
        .map((r) => r.stepId),
    }));
  } catch (err) {
    rethrowCancel(err);
    if (allRounds) throw err;
    warn(ctx, err);
    return [];
  }
}

export function verificationFreshnessRows(
  data?: VerificationFreshness[],
  { staleEnforced = false }: { staleEnforced?: boolean } = {},
): StatusSummaryItem[] {
  return (data ?? [])
    .filter((r) => r.state !== 'fresh')
    .map((r) => ({
      label: r.since === 'decision' ? 'Tree since gate 2' : `Check tree: ${r.stepId}`,
      status: 'warn',
      statusLabel:
        r.state === 'unknown'
          ? 'UNKNOWN'
          : r.state === 'changed_during_check'
            ? 'CHANGED DURING THE CHECK'
            : r.since === 'decision'
              ? 'STALE SINCE DECISION'
              : 'STALE SINCE CHECK',
      detail:
        r.state === 'unknown'
          ? 'The tree could not be compared, or no read of it before the check exists; freshness is unknown.'
          : r.state === 'changed_during_check'
            ? 'The tree changed during the check and still matches its completion tree. No writer is attributed. Informational only; the gate decision is unchanged.'
            : [
                r.since === 'decision'
                  ? 'The tree changed since the gate-2 decision.'
                  : 'The tree changed since this check completed.',
                r.laterWriters.length
                  ? `Later writing steps: ${r.laterWriters.join(', ')} (manual edits may also contribute).`
                  : '',
                staleEnforced
                  ? 'Approving needs a written reason while this stands.'
                  : 'Informational only; the gate decision is unchanged.',
              ]
                .filter(Boolean)
                .join(' '),
    }));
}
