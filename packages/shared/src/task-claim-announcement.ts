import { logger, safeErrorDetails } from './logger/index.js';
import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, isNotNull, not } from 'drizzle-orm';
import { z } from 'zod';
import { boundedLockWait, canonicalUuid, schema, type Database, type DbTx } from '@haive/database';
import { setTaskSettlementTimeout } from './task-fence.js';
import { CONFIG_KEYS, configService } from './config/config.service.js';
import { CLAIM_WRITE_LIMITS, lockTaskClaimRepository } from './task-claims.js';
import { claimReleased, liveClaimFilter, liveClaims } from './task-claim-live.js';
import {
  CLAIM_FACT_LIMITS,
  fitsClaimJson,
  boundFactSubjects,
  insertClaimDeliveries,
  matchFact,
} from './task-claim-facts.js';
import { CLAIM_COMPONENT_ID, isClaimHotspot, normalizeClaimPaths } from './task-claim-paths.js';
import { renderClaimNotice } from './task-claim-prompt.js';
import { isListableName } from './utils/fenced-agent-text.js';

export const ANNOUNCEMENT_LIMITS = {
  paths: 16,
  pathBytes: CLAIM_FACT_LIMITS.pathBytes,
  componentIds: 8,
  summaryBytes: 512,
  noticeBytes: 4096,
  perTask: 8,
};
const kinds = ['contract_change', 'rename', 'removal', 'new_api'] as const;
const singleLine = (s: string) => s.isWellFormed() && !/[\p{Cc}\u2028\u2029]/u.test(s);
const uuid = z
  .string()
  .regex(CLAIM_COMPONENT_ID)
  .refine((s) => s === canonicalUuid(s));
export function announcementSchema(limits = ANNOUNCEMENT_LIMITS) {
  return z
    .strictObject({
      paths: z
        .array(
          z
            .string()
            .min(1)
            .max(limits.pathBytes - 2)
            .refine((s) => fitsClaimJson(s, limits.pathBytes))
            .refine((s) => {
              const [path] = normalizeClaimPaths([s]);
              return (
                !!path &&
                singleLine(s) &&
                isListableName(s) &&
                isListableName(path) &&
                !isClaimHotspot(path, [])
              );
            })
            .describe(
              `At most ${limits.pathBytes} UTF-8 bytes as a JSON string, including quotes and escapes.`,
            ),
        )
        .max(limits.paths),
      componentIds: z.array(uuid).max(limits.componentIds),
      kind: z.enum(kinds),
      summary: z
        .string()
        .min(1)
        .max(limits.summaryBytes)
        .refine(
          (s) => singleLine(s) && s.trim() === s && Buffer.byteLength(s) <= limits.summaryBytes,
        ),
    })
    .refine((a) => a.paths.length + a.componentIds.length > 0)
    .transform((a) => ({
      ...a,
      paths: normalizeClaimPaths(a.paths),
      componentIds: [...new Set(a.componentIds)].sort(),
    }));
}
const input = announcementSchema();
type Announcement = z.output<typeof input>;
const callSchema = z.strictObject({ tool: z.literal('announce'), arguments: input });
const noticeBudget =
  'The entire notice must fit in 4 KiB of UTF-8, including the fixed legend, newline, fence and JSON with component names.';
export const announcementTool = {
  name: 'announce',
  description:
    'Report a change to your currently claimed non-hotspot paths or named components. Supply both lists and at least one subject. Use lowercase UUIDs and a trimmed single-line summary of at most 512 UTF-8 bytes. Never reply or relay. ' +
    noticeBudget,
  inputSchema: { ...z.toJSONSchema(input, { io: 'input' }), description: noticeBudget },
};

export function announcementKey(taskId: string, a: Announcement) {
  return (
    'announce:' +
    canonicalUuid(taskId) +
    ':' +
    createHash('sha256')
      .update(JSON.stringify([a.kind, a.paths, a.componentIds, a.summary]))
      .digest('hex')
  );
}

export function announcementData(
  a: Announcement,
  source: Pick<
    typeof schema.taskClaims.$inferSelect,
    'expectedFiles' | 'actualFiles' | 'componentIds'
  >,
  hotspots: string[],
  names: Map<string, string>,
  maxBytes = ANNOUNCEMENT_LIMITS.noticeBytes,
) {
  const files = new Set([...source.expectedFiles, ...source.actualFiles]);
  const ids = new Set(source.componentIds.map(canonicalUuid));
  if (
    a.paths.some((p) => !files.has(p) || isClaimHotspot(p, hotspots)) ||
    a.componentIds.some((id) => !ids.has(id) || !names.has(id))
  )
    return null;
  const data = boundFactSubjects(a, names);
  if (data.omitted || data.components.some((n) => !singleLine(n) || !isListableName(n)))
    return null;
  // The longest projection includes the owner's prose and every subject.
  const notice = renderClaimNotice({
    kind: a.kind,
    summary: a.summary,
    paths: data.paths,
    components: data.components,
    sameOwnerAtSend: true,
  });
  return Buffer.byteLength(notice) <= maxBytes ? data : null;
}

const seats = [
  'implement',
  'fix',
  'issue',
  'review-fix',
  'validator-fix',
  'browser-fix',
  'repair',
] as const;
const stampSchema = z.strictObject({
  version: z.literal(1),
  seat: z.enum(seats),
  canSend: z.literal(true),
  canReceive: z.boolean(),
  epoch: z.int().nonnegative(),
  stepGeneration: z.int().nonnegative(),
  claimedAt: z.string().min(1),
  repositoryId: uuid,
  userId: uuid,
  inboundExposed: z.literal(false),
});
export type ClaimContext = z.output<typeof stampSchema>;
export type ClaimSeat = ClaimContext['seat'];
export function readClaimContext(value: unknown) {
  return stampSchema.safeParse(value).data ?? null;
}
// This permission belongs to physical host dispatch sites. Producing the same output role grants nothing.
export const claimCodingSteps = {
  implementation: '07-phase-2-implement',
  dag: '06c-dag-execute',
  validation: '07b-phase-4-validate',
  browser: '08a-browser-verify',
};
const steps: Record<Exclude<ClaimSeat, 'repair'>, string> = {
  implement: claimCodingSteps.implementation,
  fix: claimCodingSteps.implementation,
  issue: claimCodingSteps.dag,
  'review-fix': claimCodingSteps.dag,
  'validator-fix': claimCodingSteps.validation,
  'browser-fix': claimCodingSteps.browser,
};
function seatMatches(seat: ClaimSeat, stepId: string) {
  return seat === 'repair' ? Object.values(steps).includes(stepId) : steps[seat] === stepId;
}

export async function announcementsEnabled(ids: Partial<Caller> & { stepId?: string } = {}) {
  return (await announcementGate(ids)) === true;
}

// Only a confirmed disable retires outstanding work. An outage postpones delivery.
export async function announcementGate(ids: Partial<Caller> & { stepId?: string } = {}) {
  try {
    const read = async (key: string) =>
      ['true', '1'].includes((await configService.getFresh(key)) ?? '');
    const [announce, claims] = await Promise.all([
      read(CONFIG_KEYS.CROSS_TASK_ANNOUNCE_ENABLED),
      read(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED),
    ]);
    return announce && claims;
  } catch (error) {
    logger.warn({ ...ids, ...safeErrorDetails(error) }, 'claim announcement switches unavailable');
    return null;
  }
}

export interface ClaimDispatch {
  taskStepId?: string;
  seat: ClaimSeat;
  userId: string;
  epoch?: number | null;
  stepGeneration: number;
  stepId: string;
}
export async function claimDispatchContext(
  db: Database,
  taskId: string,
  repositoryId: string,
  pass: ClaimDispatch,
) {
  // The invocation id is assigned only after dispatch selects a provider.
  const ids = { taskId, taskStepId: pass.taskStepId, stepId: pass.stepId };
  if (
    !seatMatches(pass.seat, pass.stepId) ||
    pass.epoch == null ||
    !(await announcementsEnabled(ids))
  )
    return null;
  try {
    const [claim] = await db
      .select({ claimedAt: schema.taskClaims.claimedAt })
      .from(schema.taskClaims)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaims.taskId))
      .where(
        and(
          liveClaimFilter(repositoryId),
          not(claimReleased),
          eq(schema.tasks.id, taskId),
          eq(schema.tasks.userId, pass.userId),
          eq(schema.tasks.orchestrationEpoch, pass.epoch),
          isNull(schema.tasks.deadAt),
        ),
      );
    return claim
      ? readClaimContext({
          version: 1,
          seat: pass.seat,
          canSend: true,
          canReceive: false,
          epoch: pass.epoch,
          stepGeneration: pass.stepGeneration,
          repositoryId,
          userId: pass.userId,
          claimedAt: claim.claimedAt,
          inboundExposed: false,
        })
      : null;
  } catch (error) {
    logger.warn({ ...ids, ...safeErrorDetails(error) }, 'claim announcement stamp unavailable');
    return null;
  }
}

interface Caller {
  taskId: string;
  taskStepId: string;
  cliInvocationId: string;
}
const inv = schema.cliInvocations,
  step = schema.taskSteps,
  task = schema.tasks;
async function lockedSender(tx: DbTx, c: Caller, repositoryId: string) {
  // Retry takes these locks in this order. The invocation lock also serializes inbound exposure.
  const [run] = await tx
    .select({ stamp: inv.claimContext, mode: inv.mode })
    .from(inv)
    .where(
      and(
        eq(inv.id, c.cliInvocationId),
        eq(inv.taskId, c.taskId),
        eq(inv.taskStepId, c.taskStepId),
        isNull(inv.summaryForStepId),
        isNotNull(inv.startedAt),
        isNull(inv.endedAt),
        isNull(inv.supersededAt),
        isNull(inv.consumedAt),
      ),
    )
    .for('update');
  const stamp = readClaimContext(run?.stamp);
  if (!run || !stamp || stamp.repositoryId !== repositoryId) return null;
  const parallel = stamp.seat === 'issue' || stamp.seat === 'review-fix';
  if (run.mode !== (parallel ? 'dag_parallel' : 'cli')) return null;
  const [row] = await tx
    .select({ stepId: step.stepId, round: step.round, repair: step.aiFixContext })
    .from(step)
    .where(
      and(
        eq(step.id, c.taskStepId),
        eq(step.taskId, c.taskId),
        eq(step.rerunGeneration, stamp.stepGeneration),
        inArray(step.status, ['running', 'waiting_cli']),
      ),
    )
    .for('share');
  if (!row || !seatMatches(stamp.seat, row.stepId)) return null;
  if (
    stamp.seat === 'repair' ? row.repair?.invocationId !== c.cliInvocationId : row.repair !== null
  )
    return null;
  const [owner] = await tx
    .select({ id: task.id })
    .from(task)
    .where(
      and(
        eq(task.id, c.taskId),
        eq(task.repositoryId, repositoryId),
        eq(task.userId, stamp.userId),
        eq(task.type, 'workflow'),
        eq(task.status, 'running'),
        isNull(task.deadAt),
        eq(task.orchestrationEpoch, stamp.epoch),
        eq(task.currentStepId, row.stepId),
        eq(task.currentRound, row.round),
      ),
    )
    .for('share');
  if (!owner) return null;
  const issue = schema.taskDagIssues,
    agent = schema.dagAgentRuns;
  if (stamp.seat === 'issue') {
    const [link] = await tx
      .select({ id: issue.id })
      .from(issue)
      .where(
        and(
          eq(issue.taskId, c.taskId),
          eq(issue.cliInvocationId, c.cliInvocationId),
          eq(issue.outcome, 'running'),
        ),
      )
      .for('share');
    if (!link) return null;
  }
  if (stamp.seat === 'review-fix') {
    const [link] = await tx
      .select({ id: agent.id })
      .from(agent)
      .innerJoin(issue, eq(agent.dagIssueId, issue.id))
      .where(
        and(
          eq(issue.taskId, c.taskId),
          eq(agent.taskId, c.taskId),
          eq(agent.cliInvocationId, c.cliInvocationId),
          eq(agent.role, 'coder'),
          eq(agent.status, 'running'),
          isNotNull(agent.startedAt),
          isNull(agent.endedAt),
          isNull(agent.consumedAt),
        ),
      )
      .for('share');
    if (!link) return null;
  }
  return stamp;
}

async function currentTenure(tx: DbTx, c: Caller, repositoryId: string) {
  const stamp = await lockedSender(tx, c, repositoryId);
  if (!stamp) return null;
  const [live] = await tx
    .select({ at: schema.taskClaims.claimedAt })
    .from(schema.taskClaims)
    .innerJoin(task, eq(task.id, schema.taskClaims.taskId))
    .where(and(liveClaimFilter(repositoryId), eq(task.id, c.taskId), not(claimReleased)));
  return live?.at === stamp.claimedAt ? stamp : null;
}

const TRANSACTION_MS = 5000;
async function bounded<T>(
  db: Database,
  work: (tx: DbTx) => Promise<T>,
  transactionMs = TRANSACTION_MS,
) {
  return db.transaction(async (tx) => {
    await setTaskSettlementTimeout(tx, transactionMs);
    return work(tx);
  });
}

export async function canMountClaims(
  db: Database,
  c: Caller,
  context: unknown,
  hasWorktree: boolean,
) {
  const initial = readClaimContext(context);
  if (!initial || !(await announcementsEnabled(c))) return false;
  try {
    const fresh = await bounded(db, (tx) =>
      boundedLockWait(
        tx,
        () => currentTenure(tx, c, initial.repositoryId),
        CLAIM_WRITE_LIMITS.lateLockMs,
      ),
    );
    return !!fresh && (fresh.seat !== 'repair' || hasWorktree);
  } catch (error) {
    logger.warn({ ...c, ...safeErrorDetails(error) }, 'claim announcement mount check failed');
    return false;
  }
}

export type AnnouncementResult =
  'accepted' | 'invalid-arguments' | 'not-allowed' | 'limit-reached' | 'unavailable';
export async function admitAnnouncement(
  db: Database,
  c: Caller,
  body: unknown,
  perTask = ANNOUNCEMENT_LIMITS.perTask,
): Promise<AnnouncementResult> {
  const parsed = callSchema.safeParse(body);
  if (!parsed.success) return 'invalid-arguments';
  if (!(await announcementsEnabled(c))) return 'not-allowed';
  const a = parsed.data.arguments;
  try {
    const owner = await db.query.tasks.findFirst({
      where: eq(task.id, c.taskId),
      columns: { repositoryId: true },
    });
    const repositoryId = owner?.repositoryId;
    if (!repositoryId) return 'not-allowed';
    return await bounded<AnnouncementResult>(db, async (tx) => {
      const hotspots = await lockTaskClaimRepository(
        tx,
        repositoryId,
        CLAIM_WRITE_LIMITS.repositoryLockMs,
      );
      if (!hotspots) return 'not-allowed';
      return boundedLockWait<AnnouncementResult>(
        tx,
        async () => {
          const stamp = await lockedSender(tx, c, repositoryId);
          if (!stamp || !(await announcementsEnabled(c))) return 'not-allowed';
          const claims = await liveClaims(tx, repositoryId);
          const source = claims.find((p) => p.taskId === c.taskId);
          if (!source || source.released || source.claimedAt !== stamp.claimedAt)
            return 'not-allowed';
          const events = schema.taskClaimEvents;
          const publicationKey = announcementKey(source.taskId, a);
          // Receiver count, step changes and summary expiry have no effect on this task's budget.
          const previous = await tx
            .select({ key: events.publicationKey })
            .from(events)
            .where(and(eq(events.sourceTaskId, c.taskId), eq(events.kind, 'announce')));
          if (previous.some((row) => row.key === publicationKey)) return 'accepted';
          const node = schema.planNodes;
          const names = new Map<string, string>();
          if (a.componentIds.length) {
            const rows = await tx
              .select({ id: node.id, title: node.title })
              .from(node)
              .where(and(eq(node.repositoryId, repositoryId), inArray(node.id, a.componentIds)));
            for (const row of rows) names.set(row.id, row.title);
          }
          const data = announcementData(a, source, hotspots, names);
          if (!data) return 'invalid-arguments';
          if (previous.length >= perTask) return 'limit-reached';
          const [event] = await tx
            .insert(events)
            .values({
              publicationKey,
              kind: 'announce',
              announceKind: a.kind,
              repositoryId,
              sourceTaskId: c.taskId,
              sourceUserId: source.userId,
              sourceStepId: c.taskStepId,
              sourceInvocationId: c.cliInvocationId,
              sourceClaimedAt: source.claimedAt,
              summary: a.summary,
              data,
            })
            .returning({ id: events.id });
          if (!event) throw new Error('Missing announcement');
          const deliveries = claims.flatMap((peer) => {
            if (peer.released || peer.taskId === source.taskId) return [];
            const match = matchFact(a, peer, hotspots, names);
            if (!match.paths.length && !match.componentIds.length) return [];
            const subset = boundFactSubjects(match, names);
            return [
              {
                eventId: event.id,
                receiverTaskId: peer.taskId,
                receiverClaimedAt: peer.claimedAt,
                sameOwnerAtSend: peer.userId === source.userId,
                matchedPaths: subset.paths,
                componentNames: subset.components,
                matchesIncomplete: subset.matchesIncomplete,
                // Prompt is the sole channel. Commit its choice with the publication.
                state: 'prompt_pending' as const,
              },
            ];
          });
          await insertClaimDeliveries(tx, deliveries);
          return 'accepted';
        },
        CLAIM_WRITE_LIMITS.lateLockMs,
      );
    });
  } catch (error) {
    logger.warn({ ...c, ...safeErrorDetails(error) }, 'claim announcement admission failed');
    return 'unavailable';
  }
}
