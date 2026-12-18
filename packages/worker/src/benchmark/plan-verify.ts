import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { PlanPatchError, planNodePath, type PlanNodeSkeleton } from '@haive/shared/plan';
import {
  PlanBreadthError,
  assertPlanPatchWithinBreadth,
} from '../step-engine/steps/plan/_plan-breadth.js';
import { applyAgentPatch, parsePlanPatch } from '../step-engine/steps/plan/_plan-prompt.js';

/**
 * Runs a candidate's raw plan reply through the production parser, the production breadth guard
 * and the shared applier once, against a fresh disposable copy of the captured plan state, then
 * rolls everything back. The semantic expansion stop (`ensureSemanticExpansionResolution`) is not
 * part of this: it decides whether an expansion is worth keeping, not whether a patch is valid.
 *
 * The injected `db` MUST be a disposable database: the seed uses the captured node ids as primary
 * keys and nothing here can tell a scratch database from a real one. The caller bounds the reply
 * length and the captured size too; `MAX_REPLY_BYTES` and `MAX_CAPTURED_NODES` are only cheap
 * backstops. Captured edges are seeded; captured code links are NOT (the applier's checks read
 * nodes and edges only).
 */

/** Backstops, injectable through `limits.caps`. */
export const MAX_CAPTURED_NODES = 5000;
export const MAX_REPLY_BYTES = 1024 * 1024;

/**
 * `maxNodes` bounds the nodes the PATCH touches (created + updated), as the pure grader does.
 * `maxDepth` is the depth below the PLAN ROOT counting the whole ancestry (the grader counts below
 * the expansion root; only this check can see a captured node's own ancestry). `maxChildren`
 * bounds the children of one parent. Depth and breadth reject only what the patch newly crosses
 * or worsens relative to the captured state, per node and per parent.
 */
export type PlanVerifyLimits = {
  maxNodes: number;
  maxDepth: number;
  maxChildren: number;
  caps?: { maxCapturedNodes?: number; maxReplyBytes?: number };
};

export type CapturedEdge = {
  fromId: string;
  toId: string;
  kind: 'depends_on' | 'affects' | 'implements';
};

export type CapturedPlan = {
  nodes: PlanNodeSkeleton[];
  targetId: string | null;
  edges?: CapturedEdge[];
};

export type PlanMeasure = {
  /** Size of the whole resulting plan; informational. */
  nodes: number;
  maxDepth: number;
  maxChildren: number;
  violations: ('nodes' | 'depth' | 'breadth')[];
};

export type PlanVerifyOutcome =
  | {
      status: 'applied';
      created: number;
      updated: number;
      deleted: number;
      dropped: number;
      measure: PlanMeasure;
    }
  | {
      status: 'rejected';
      code:
        'parse' | 'invalid' | 'conflict' | 'not_found' | 'dropped' | 'nodes' | 'depth' | 'breadth';
    }
  | { status: 'unavailable'; code: 'bad_state' | 'busy' | 'repository_gone' | 'db' };

/** The captured state cannot be a plan. The message is a fixed code, never captured text. */
export class PlanVerifyRefusal extends Error {
  constructor(code: string) {
    super(`plan-verify: ${code}`);
    this.name = 'PlanVerifyRefusal';
  }
}

const UUID_STRICT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INT4_MAX = 2147483647;
const isInt4 = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= -2147483648 && n <= INT4_MAX;

export function validateCapturedPlan(
  nodes: readonly PlanNodeSkeleton[],
  edges: readonly CapturedEdge[] = [],
): void {
  for (const n of nodes) {
    if (!UUID_STRICT.test(n.id)) throw new PlanVerifyRefusal('id');
    if (n.parentId !== null && !UUID_STRICT.test(n.parentId))
      throw new PlanVerifyRefusal('parent-id');
    if (!schema.planNodeKindEnum.enumValues.includes(n.kind)) throw new PlanVerifyRefusal('kind');
    if (!schema.planNodeStatusEnum.enumValues.includes(n.status))
      throw new PlanVerifyRefusal('status');
    if (!schema.planNodeOriginEnum.enumValues.includes(n.createdBy)) {
      throw new PlanVerifyRefusal('created-by');
    }
    if (!isInt4(n.ordinal)) throw new PlanVerifyRefusal('ordinal');
    if (typeof n.title !== 'string' || n.title.length < 1 || n.title.length > 512) {
      throw new PlanVerifyRefusal('title');
    }
  }
  const byId = new Map<string, PlanNodeSkeleton>();
  for (const n of nodes) {
    if (byId.has(n.id)) throw new PlanVerifyRefusal('duplicate-id');
    byId.set(n.id, n);
  }
  if (nodes.filter((n) => n.parentId === null).length !== 1) {
    throw new PlanVerifyRefusal('root-count');
  }
  for (const n of nodes) {
    if (n.parentId !== null && !byId.has(n.parentId)) throw new PlanVerifyRefusal('parent-missing');
    if (!isInt4(n.version) || n.version < 1) throw new PlanVerifyRefusal('version');
  }
  const paths = new Map<string, string>();
  for (const n of nodes) {
    const trail: PlanNodeSkeleton[] = [];
    const seen = new Set<string>();
    let cursor: PlanNodeSkeleton | undefined = n;
    while (cursor && !paths.has(cursor.id)) {
      if (seen.has(cursor.id)) throw new PlanVerifyRefusal('cycle');
      seen.add(cursor.id);
      trail.push(cursor);
      cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
    }
    for (const step of trail.reverse()) {
      const parentPath = step.parentId === null ? null : paths.get(step.parentId)!;
      paths.set(step.id, planNodePath(parentPath, step.id));
    }
  }
  for (const n of nodes) {
    if (n.path !== paths.get(n.id)) throw new PlanVerifyRefusal('path');
  }
  for (const e of edges) {
    if (!schema.planEdgeKindEnum.enumValues.includes(e.kind))
      throw new PlanVerifyRefusal('edge-kind');
    if (!byId.has(e.fromId) || !byId.has(e.toId)) throw new PlanVerifyRefusal('edge-end');
  }
}

/** Depth is the number of ancestors above a node (the root is 0), read from its whole materialized path. */
export function measureShape(nodes: { parentId: string | null; path: string }[]): {
  maxDepth: number;
  maxChildren: number;
} {
  const children = new Map<string, number>();
  let maxDepth = 0;
  for (const n of nodes) {
    maxDepth = Math.max(maxDepth, n.path.split('/').filter(Boolean).length - 1);
    if (n.parentId !== null) children.set(n.parentId, (children.get(n.parentId) ?? 0) + 1);
  }
  return { maxDepth, maxChildren: Math.max(0, ...children.values()) };
}

/**
 * `touched` is the node count of the patch; `baseline` is the captured nodes. Depth is a violation
 * for a node over the limit AND deeper than it was captured (a node the patch created has
 * baseline 0); breadth likewise per parent (a parent with no captured children has baseline 0).
 * `maxDepth` / `maxChildren` of the result are the whole-plan maxima after the patch.
 */
export function measurePlan(
  nodes: { id: string; parentId: string | null; path: string }[],
  limits: PlanVerifyLimits,
  opts: {
    touched?: number;
    baseline?: { id: string; parentId: string | null; path: string }[];
  } = {},
): PlanMeasure {
  const { maxDepth, maxChildren } = measureShape(nodes);
  const depthOf = (path: string) => path.split('/').filter(Boolean).length - 1;
  const baseDepth = new Map<string, number>();
  const baseChildren = new Map<string, number>();
  for (const n of opts.baseline ?? []) {
    baseDepth.set(n.id, depthOf(n.path));
    if (n.parentId !== null) baseChildren.set(n.parentId, (baseChildren.get(n.parentId) ?? 0) + 1);
  }
  const afterChildren = new Map<string, number>();
  let deeper = false;
  for (const n of nodes) {
    const depth = depthOf(n.path);
    if (depth > limits.maxDepth && depth > (baseDepth.get(n.id) ?? 0)) deeper = true;
    if (n.parentId !== null)
      afterChildren.set(n.parentId, (afterChildren.get(n.parentId) ?? 0) + 1);
  }
  const wider = [...afterChildren].some(
    ([parent, count]) => count > limits.maxChildren && count > (baseChildren.get(parent) ?? 0),
  );
  const violations: PlanMeasure['violations'] = [];
  if ((opts.touched ?? 0) > limits.maxNodes) violations.push('nodes');
  if (deeper) violations.push('depth');
  if (wider) violations.push('breadth');
  return { nodes: nodes.length, maxDepth, maxChildren, violations };
}

class Rollback extends Error {
  constructor(readonly outcome: PlanVerifyOutcome) {
    super('plan-verify: rollback');
  }
}

const unavailableDb = (): PlanVerifyOutcome => ({ status: 'unavailable', code: 'db' });

/** The SQLSTATE class (first two characters) of a database error on `err` or its causes, else null. */
export function sqlStateClass(err: unknown): string | null {
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && cursor && typeof cursor === 'object'; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code.slice(0, 2);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return null;
}

/** Data exception (22) and integrity violation (23): the data was refused, the database is fine. */
const isDataRefusal = (err: unknown) => {
  const c = sqlStateClass(err);
  return c === '22' || c === '23';
};

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

async function seed(
  tx: Tx,
  nodes: readonly PlanNodeSkeleton[],
  edges: readonly CapturedEdge[],
  ids: { userId: string; repositoryId: string },
): Promise<string> {
  const token = randomBytes(16).toString('hex');
  await tx.insert(schema.users).values({
    id: ids.userId,
    emailEncrypted: `plan-verify-${token}`,
    emailBlindIndex: token,
    passwordHash: token,
  });
  await tx.insert(schema.repositories).values({
    id: ids.repositoryId,
    userId: ids.userId,
    name: 'plan-verify',
    source: 'blank',
  });
  const [task] = await tx
    .insert(schema.tasks)
    .values({
      userId: ids.userId,
      repositoryId: ids.repositoryId,
      type: 'plan',
      title: 'plan-verify',
    })
    .returning({ id: schema.tasks.id });
  const depthOf = (n: PlanNodeSkeleton) => n.path.split('/').length;
  const byDepth = [...nodes].sort(
    (a, b) => depthOf(a) - depthOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const n of byDepth) {
    await tx.insert(schema.planNodes).values({
      id: n.id,
      repositoryId: ids.repositoryId,
      parentId: n.parentId,
      path: n.path,
      ordinal: n.ordinal,
      title: n.title,
      kind: n.kind,
      status: n.status,
      taskable: n.taskable,
      version: n.version,
      createdBy: n.createdBy,
      sourceTaskId: null,
      lastReviewedAt: n.lastReviewedAt,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
    });
  }
  for (const e of edges) {
    await tx.insert(schema.planNodeEdges).values({
      repositoryId: ids.repositoryId,
      fromNodeId: e.fromId,
      toNodeId: e.toId,
      kind: e.kind,
    });
  }
  return task!.id;
}

async function run(
  tx: Tx,
  input: {
    captured: CapturedPlan;
    reply: string;
    limits: PlanVerifyLimits;
  },
  ids: { userId: string; repositoryId: string },
): Promise<PlanVerifyOutcome> {
  let taskId: string;
  try {
    taskId = await seed(tx, input.captured.nodes, input.captured.edges ?? [], ids);
  } catch (err) {
    return isDataRefusal(err) ? { status: 'unavailable', code: 'bad_state' } : unavailableDb();
  }
  const selfNodeId = input.captured.targetId;
  let patch: ReturnType<typeof parsePlanPatch> = null;
  try {
    patch = parsePlanPatch(input.reply);
  } catch {
    patch = null;
  }
  if (!patch) return { status: 'rejected', code: 'parse' };
  try {
    await assertPlanPatchWithinBreadth(
      tx as unknown as Database,
      ids.repositoryId,
      patch.ops,
      selfNodeId,
      input.limits.maxChildren,
    );
  } catch (err) {
    return err instanceof PlanBreadthError
      ? { status: 'rejected', code: 'breadth' }
      : unavailableDb();
  }
  let applied;
  try {
    applied = await applyAgentPatch(tx, patch, {
      repositoryId: ids.repositoryId,
      sourceTaskId: taskId,
      ...(selfNodeId ? { selfNodeId } : {}),
    });
  } catch (err) {
    if (!(err instanceof PlanPatchError)) {
      return isDataRefusal(err) ? { status: 'rejected', code: 'invalid' } : unavailableDb();
    }
    switch (err.kind) {
      case 'invalid':
      case 'conflict':
      case 'not_found':
        return { status: 'rejected', code: err.kind };
      case 'busy':
      case 'repository_gone':
        return { status: 'unavailable', code: err.kind };
    }
  }
  const rows = await tx
    .select({
      id: schema.planNodes.id,
      parentId: schema.planNodes.parentId,
      path: schema.planNodes.path,
    })
    .from(schema.planNodes)
    .where(eq(schema.planNodes.repositoryId, ids.repositoryId));
  if (applied.dropped.length > 0) return { status: 'rejected', code: 'dropped' };
  const measure = measurePlan(rows, input.limits, {
    touched: applied.created.length + applied.updated.length,
    baseline: input.captured.nodes,
  });
  const violated = measure.violations[0];
  if (violated) return { status: 'rejected', code: violated };
  return {
    status: 'applied',
    created: applied.created.length,
    updated: applied.updated.length,
    deleted: applied.deleted.length,
    dropped: applied.dropped.length,
    measure,
  };
}

export async function verifyPlanPatch(
  db: Database,
  input: {
    captured: CapturedPlan;
    reply: string;
    limits: PlanVerifyLimits;
    ids?: { userId?: string; repositoryId?: string };
  },
): Promise<PlanVerifyOutcome> {
  try {
    if (input.captured.nodes.length > (input.limits.caps?.maxCapturedNodes ?? MAX_CAPTURED_NODES)) {
      throw new PlanVerifyRefusal('too-many-nodes');
    }
    validateCapturedPlan(input.captured.nodes, input.captured.edges);
    if (
      input.captured.targetId !== null &&
      !input.captured.nodes.some((n) => n.id === input.captured.targetId)
    ) {
      throw new PlanVerifyRefusal('target-missing');
    }
  } catch {
    return { status: 'unavailable', code: 'bad_state' };
  }
  if (Buffer.byteLength(input.reply) > (input.limits.caps?.maxReplyBytes ?? MAX_REPLY_BYTES)) {
    return { status: 'rejected', code: 'parse' };
  }
  const ids = {
    userId: input.ids?.userId ?? randomUUID(),
    repositoryId: input.ids?.repositoryId ?? randomUUID(),
  };
  try {
    await db.transaction(async (tx) => {
      throw new Rollback(await run(tx, input, ids));
    });
  } catch (err) {
    if (err instanceof Rollback) return err.outcome;
  }
  return unavailableDb();
}
