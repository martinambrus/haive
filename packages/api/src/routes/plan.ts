import {
  assertCheckoutMutationOwner,
  requireCheckoutAccess,
  CheckoutUnavailableError,
} from '@haive/shared/checkout-access';
import {
  admitUnderFence,
  withAdmittedCheckoutMutation,
} from '../lib/admitted-checkout-mutation.js';
import {
  QueueAddTimeoutError,
  QueueOutcomeUnknownError,
  QueueUnavailableError,
} from '../lib/queue-bounded.js';
import { safeErrorDetails, scrubErrorPaths } from '@haive/shared/logger';
import { Hono } from 'hono';
import { z } from 'zod';
import { access } from 'node:fs/promises';
import { lstatNoFollow, removeNoFollow } from '@haive/shared/fs-safe';
import path from 'node:path';
import {
  gitRemoteIdentity,
  hasAmbiguousGitUserinfo,
  isAllowedGitTransportUrl,
  redactEditableGitUrl,
} from '@haive/shared/schemas';
import { gitRead, planScratchRefusal } from '@haive/shared/plan-merge-admission';
import { PlanMergeConflictError } from '../lib/plan-merge-conflict.js';
import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  TASK_START_LOCK_TIMEOUT_MS,
  lockRepositoryTasksKey,
  schema,
  type DbTx,
} from '@haive/database';
import {
  CONFIG_KEYS,
  canUseMuseCode,
  HAIVE_DATA_FILES,
  PLAN_MERGE_MESSAGE_EVENT,
  configService,
  createPlanEdgeRequestSchema,
  createPlanNodeRequestSchema,
  isReadOnlyLocalRepo,
  planAdvisoryRequestSchema,
  planBuildRequestSchema,
  planChatRequestSchema,
  planMergeStartRequestSchema,
  planSequenceRequestSchema,
  planSnapshotSaveRequestSchema,
  logger,
  PLAN_MERGE_LIVE_STATUSES,
  resolveDefaultCliProvider,
  updatePlanNodeRequestSchema,
  resolvePlanNodeRequestSchema,
  type PlanPatch,
} from '@haive/shared';
import {
  IMPACT_DEFAULT_VIEW_DEPTH,
  PlanPatchError,
  ancestryOf,
  applyPlanPatch,
  retryPlanConflict,
  computeImpact,
  computePlanReady,
  computePlanSequence,
  describePlanDefects,
  findPlanRoot,
  askedParents,
  computeSequenceProgress,
  loadPlanEdges,
  loadPlanNode,
  loadPlanNodes,
  loadPlanSkeletons,
  type DbOrTx,
  type SequenceProgress,
  loadPlanTouchedTasks,
  lockPlanMerge,
  renderImpactMermaid,
  toEdgeViews,
  toNodeViews,
} from '@haive/shared/plan';
import { getDb } from '../db.js';
import { appendPlanAnswer, humanPlanAction } from '@haive/shared/plan-resolution';
import { resolveRepoRoot } from './repos.js';
import { readOptionalJsonObject } from '../lib/json-object.js';
import {
  PLAN_DELETE_BLOCKING_TYPES,
  planDeleteRefusal,
  type PlanDeleteRefusal,
} from '../lib/plan-delete-refusal.js';
import { requireAuth } from '../middleware/auth.js';
import { admitNewWork, requireNewWorkAllowed } from '../middleware/maintenance.js';
import { HttpError, type AppEnv } from '../context.js';
import { enqueuePlanTask, spawnPlanTask } from '../lib/spawn-plan-task.js';
import { boundedLockWait } from '../lib/repository-busy.js';
import { enqueueStart } from '../lib/task-start.js';
import { loadUsableProvider, writeStepCliChoice } from '../lib/step-cli-choice.js';
import { loadOpenPlanAdvisories, OPEN_PLAN_TASK_STATES } from '../lib/plan-advisories.js';
import {
  discardUnownedPlanMerge,
  enqueuePlanMirrorRefresh,
  pullPlanMirror,
  savePlanMirror,
} from '../lib/plan-mirror.js';
import { cancelTaskIfOpen, enqueueCancelJob } from '../lib/cancel-task.js';
import { stopActiveCliInvocations } from '../lib/task-control.js';
import { auditCancelledTaskPause } from './tasks/_helpers.js';

const PLAN_CLARIFY_STEP_ID = '00b-plan-clarify';

/** A build asking clarifying questions, or about to expand the outline they shaped, owns the
 *  plan's root until it ends: deleting or replacing it would leave the questions about, or the
 *  expansion working on, a plan the owner's answers never reached. */
async function refuseRootChangeDuringClarify(
  repositoryId: string,
  message = 'A plan build is asking clarifying questions about this outline. Finish or cancel it before deleting or replacing the plan root.',
): Promise<void> {
  const open = await getDb()
    .select({ metadata: schema.tasks.metadata })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.tasks.type, 'plan_build'),
        notInArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
      ),
    );
  if (open.some((t) => (t.metadata as { planClarify?: unknown } | null)?.planClarify === true)) {
    throw new HttpError(409, message);
  }
}

export const planRoutes = new Hono<AppEnv>();

planRoutes.use('*', requireAuth);

/** 404 unless the repository exists and belongs to the caller. Every route in
 *  this file goes through it — a plan is repo-scoped, so ownership of the repo
 *  IS the authorization check. */
async function requireOwnedRepo(c: {
  get: (k: 'userId') => string;
  req: { param: (k: string) => string };
}) {
  const userId = c.get('userId');
  const repositoryId = c.req.param('id');
  const repo = await getDb().query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      name: true,
      storagePath: true,
      localPath: true,
      remoteUrl: true,
      source: true,
      writable: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  return { userId, repositoryId, repo };
}

const userActiveRequestSchema = z.object({
  deltaMs: z.number().int().min(0).max(60_000),
});

planRoutes.post('/:id/plan/user-active', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  const { deltaMs } = userActiveRequestSchema.parse(await c.req.json());
  if (deltaMs > 0) {
    // Receipt hour, in UTC wall clock like the other timestamp columns. A flush
    // crossing an hour belongs wholly to this hour.
    const hourStart = new Date();
    hourStart.setUTCMinutes(0, 0, 0);
    await getDb()
      .insert(schema.planActiveTime)
      .values({ repositoryId, userId, hourStart, activeMs: deltaMs })
      .onConflictDoUpdate({
        target: [
          schema.planActiveTime.repositoryId,
          schema.planActiveTime.userId,
          schema.planActiveTime.hourStart,
        ],
        set: { activeMs: sql`least(${schema.planActiveTime.activeMs} + ${deltaMs}, 3600000)` },
      });
  }
  return c.json({ ok: true });
});

/** Map the shared applier's typed refusal onto HTTP. `conflict` is a 409 the UI
 *  must SHOW: a silent refetch would discard the loser's edit without telling
 *  anyone it happened. A repository deleted meanwhile is a 404 like a missing node. */
function planError(err: unknown): never {
  if (err instanceof PlanPatchError) {
    const status =
      err.kind === 'conflict' || err.kind === 'busy'
        ? 409
        : err.kind === 'not_found' || err.kind === 'repository_gone'
          ? 404
          : 400;
    throw new HttpError(status, err.message, `plan_${err.kind}`);
  }
  throw err;
}

async function requirePlanCanvasEnabled(): Promise<void> {
  const enabled = await configService.get(CONFIG_KEYS.PLAN_CANVAS_ENABLED);
  if (enabled === 'false') {
    throw new HttpError(409, 'The plan canvas is disabled', 'plan_canvas_disabled');
  }
}

async function requireNode(repositoryId: string, nodeId: string) {
  const node = await loadPlanNode(getDb(), repositoryId, nodeId);
  if (!node) throw new HttpError(404, 'Plan node not found');
  return node;
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

/** Root plus its immediate children. The entry point the canvas loads first;
 *  descending fetches one level at a time, so nothing preloads the whole tree. */
/** Task states that mean a task is still the user's to finish — not terminal, and
 *  not something a second run should start alongside. Shared by the merge
 *  conversation and the ordering pass, which both refuse to double up. */
const OPEN_TASK_STATES = OPEN_PLAN_TASK_STATES;

/** Both ids the one sequencing step is registered under — plan_build's and the
 *  standalone plan_sequence workflow's. Naming only one would silently count a
 *  repository's passes as never having happened. */
const SEQUENCE_STEP_IDS = ['03-plan-sequence', '00-plan-sequence'] as const;

/** A step id no row can carry. See `loadSequenceProgress`. */
const NO_CURRENT_STEP = '';

function findOpenPlanSequence(
  repositoryId: string,
  db: Pick<ReturnType<typeof getDb>, 'query'> = getDb(),
) {
  // An ordering pass already running is why the button must be gated: a second one
  // would see the first's rows as not-yet-answered and re-ask the very same groups.
  return db.query.tasks.findFirst({
    where: and(
      eq(schema.tasks.repositoryId, repositoryId),
      eq(schema.tasks.type, 'plan_sequence'),
      inArray(schema.tasks.status, [...OPEN_TASK_STATES]),
    ),
    columns: { id: true },
  });
}

/**
 * How much of the plan still needs a reader to decide its build order.
 *
 * The asked-set spans every sequencing pass this repository has run, so the number
 * shrinks as passes complete rather than restating the same total. `askedParents`
 * is given a step id that matches nothing on purpose: from outside any pass, only a
 * row that ANSWERED counts as asked, so a group whose agent failed is correctly
 * still outstanding.
 */
async function loadSequenceProgress(
  repositoryId: string,
  nodes: Parameters<typeof computeSequenceProgress>[0],
  edges: Parameters<typeof computeSequenceProgress>[1],
): Promise<SequenceProgress & { activeTaskId: string | null }> {
  const active = await findOpenPlanSequence(repositoryId);
  const rows = await getDb()
    .select({
      agentId: schema.taskStepAgentMinings.agentId,
      status: schema.taskStepAgentMinings.status,
      taskStepId: schema.taskStepAgentMinings.taskStepId,
    })
    .from(schema.taskStepAgentMinings)
    .innerJoin(schema.taskSteps, eq(schema.taskSteps.id, schema.taskStepAgentMinings.taskStepId))
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        inArray(schema.taskSteps.stepId, [...SEQUENCE_STEP_IDS]),
      ),
    );
  return {
    ...computeSequenceProgress(nodes, edges, askedParents(rows, NO_CURRENT_STEP)),
    activeTaskId: active?.id ?? null,
  };
}

/**
 * Nodes with a task that is still the user's to finish.
 *
 * Readiness cannot be read off `plan_nodes.status` alone: nothing writes
 * `in_progress` when a task starts — `completePlanNodesForTask` is the only
 * status writer and it runs at completion — so a node with a task running still
 * says `todo`. A finished, failed or cancelled task deliberately does NOT count:
 * completion greens the node (which excludes it anyway), and an abandoned task
 * leaves work that should be offered again.
 *
 * EVERY role counts, not only `implements`. A `touched` link means a live task is
 * changing code this node covers — from the spec writer's affected-components
 * pass, or from a task created across several nodes — and offering that node as
 * the next thing to pick up sends two people into the same files. The link is
 * not a claim the node is being finished; it is evidence work is in flight there,
 * which is exactly what "what should I start now" has to route around. So a task
 * spanning twelve nodes withholds twelve of them for its duration, deliberately.
 */
async function loadOpenTaskNodeIds(repositoryId: string): Promise<Set<string>> {
  const rows = await getDb()
    .select({ nodeId: schema.planNodeTasks.nodeId })
    .from(schema.planNodeTasks)
    .innerJoin(schema.planNodes, eq(schema.planNodes.id, schema.planNodeTasks.nodeId))
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.planNodeTasks.taskId))
    .where(
      and(
        eq(schema.planNodes.repositoryId, repositoryId),
        inArray(schema.tasks.status, [...OPEN_TASK_STATES]),
      ),
    );
  const advisories = await loadOpenPlanAdvisories(getDb(), repositoryId);
  return new Set([...rows.map((r) => r.nodeId), ...advisories.map((r) => r.nodeId)]);
}

/** How many ready nodes the list endpoint will render. A plan whose nodes
 *  declare no dependencies has a ready set the size of its taskable leaves
 *  (7,079 on the dev install), and that is a filtered VIEW of a canvas, not a
 *  payload worth shipping whole. The count on the button is unclamped; only the
 *  list is, and it says when it clamped. */
const PLAN_READY_LIST_LIMIT = 200;

planRoutes.get('/:id/plan', async (c) => {
  const { repositoryId, repo } = await requireOwnedRepo(c);
  const db = getDb();
  const [skeletons, edges, touched] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanEdges(db, repositoryId),
    loadPlanTouchedTasks(db, repositoryId),
  ]);
  const root = skeletons.find((n) => n.parentId === null) ?? null;
  if (!root) {
    return c.json({
      repositoryName: repo.name,
      root: null,
      children: [],
      nodeCount: 0,
      defects: { cycles: [], ancestorDeps: [] },
    });
  }
  const derived = computePlanSequence(skeletons, edges, touched);
  const children = skeletons.filter((n) => n.parentId === root.id);
  const ordering = await loadSequenceProgress(repositoryId, skeletons, edges);
  const { readyIds, nextId } = computePlanReady(
    skeletons,
    derived,
    await loadOpenTaskNodeIds(repositoryId),
  );
  const next = nextId ? (skeletons.find((n) => n.id === nextId) ?? null) : null;
  const bodies = new Map([
    [root.id, (await loadPlanNode(db, repositoryId, root.id))?.body ?? null],
  ]);
  return c.json({
    repositoryName: repo.name,
    root: toNodeViews([root], derived, bodies)[0],
    children: toNodeViews(children, derived),
    nodeCount: skeletons.length,
    // Dependency knots ride the overview because they are a property of the
    // PLAN, not of any one node: a cycle has two ends and neither is the place
    // to report it. MEASURED on the dev install, one 4106-node plan carries 5
    // dependency cycles and 11 dependencies on an own ancestor — all
    // permanently unsatisfiable, and none of them visible anywhere before this.
    defects: describePlanDefects(skeletons, edges, derived),
    // Rides the overview for the same reason `defects` does: it is a property of
    // the PLAN, not of any node, and this route already loads the skeletons and
    // edges it needs. Not polled — an ordering pass runs for hours and the page
    // re-reads this when the user comes back to it.
    ordering,
    // Same argument again: "what do I start next" is a question about the plan.
    // The pick is served here and the SET behind it from `/plan/ready`, because
    // the count is what the page always needs and the list is what it needs only
    // when someone asks to see it.
    nextUp: {
      node: next
        ? {
            id: next.id,
            title: next.title,
            kind: next.kind,
            taskable: next.taskable,
            sequence: derived.sequenceById.get(next.id) ?? 0,
          }
        : null,
      readyCount: readyIds.length,
    },
  });
});

/** The four boundaries a portable plan crosses: DB -> files -> commit -> remote. */
planRoutes.get('/:id/plan/snapshot', async (c) => {
  const { repositoryId, repo } = await requireOwnedRepo(c);
  const db = getDb();
  const state = await db.query.planMirrorState.findFirst({
    where: eq(schema.planMirrorState.repositoryId, repositoryId),
    columns: { revision: true, writtenRevision: true, lastError: true },
  });
  const repoRoot = repo.storagePath ?? repo.localPath;
  const paths = [HAIVE_DATA_FILES.plan, HAIVE_DATA_FILES.planMarkdown];
  const filesExist = repoRoot
    ? (
        await Promise.all(
          paths.map((rel) =>
            access(path.join(repoRoot, rel))
              .then(() => true)
              .catch(() => false),
          ),
        )
      ).every(Boolean)
    : false;

  let gitAvailable: boolean | null = false;
  let tracked: boolean | null = false;
  let uncommitted: boolean | null = false;
  let branch: string | null = null;
  let pushed: boolean | null = null;
  // Whether there is anywhere to push TO. Read from git rather than from
  // `repositories.remote_url`, because it is git that push and pull obey — a
  // column saying otherwise would offer the user a button that cannot work.
  let originUrl: string | null = null;
  let hasOrigin: boolean | null = false;
  if (repoRoot) {
    const entry = await lstatNoFollow(repoRoot, '.git', { strict: true }).catch(() => undefined);
    if (entry === undefined || entry?.kind === 'symlink') gitAvailable = null;
    else if (entry !== null) {
      const inside = await gitRead(repoRoot, ['rev-parse', '--is-inside-work-tree']);
      gitAvailable = inside.ok ? inside.stdout === 'true' : null;
    }
    if (gitAvailable === null) {
      tracked = null;
      uncommitted = null;
      hasOrigin = null;
    } else if (gitAvailable) {
      const origin = await gitRead(repoRoot, ['remote', 'get-url', '--all', 'origin']);
      if (origin.ok) {
        const pushOrigin = await gitRead(repoRoot, [
          'remote',
          'get-url',
          '--push',
          '--all',
          'origin',
        ]);
        if (pushOrigin.ok) {
          const urls = [...origin.stdout.split('\n'), ...pushOrigin.stdout.split('\n')];
          hasOrigin = urls.every(isAllowedGitTransportUrl);
          if (hasOrigin) {
            // Reconciliation can leave only the binding in Git. Consult the saved
            // spelling for display when it still describes this exact origin.
            const saved = repo.remoteUrl;
            const current = urls[0]!;
            originUrl = redactEditableGitUrl(
              saved && hasAmbiguousGitUserinfo(saved) && gitRemoteIdentity(saved) === current
                ? saved
                : current,
            );
          }
        } else hasOrigin = null;
      } else hasOrigin = origin.code === 2 ? false : null;
      const [trackedResults, status, branchResult, upstream] = await Promise.all([
        Promise.all(
          paths.map((rel) => gitRead(repoRoot, ['ls-files', '--error-unmatch', '--', rel])),
        ),
        gitRead(repoRoot, [
          '--no-optional-locks',
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--',
          ...paths,
        ]),
        gitRead(repoRoot, ['branch', '--show-current']),
        gitRead(repoRoot, ['rev-parse', '--abbrev-ref', '@{upstream}']),
      ]);
      if (trackedResults.some((result) => result.code === 1)) tracked = false;
      else tracked = trackedResults.every((result) => result.ok) ? true : null;
      uncommitted = status.ok ? status.stdout.length > 0 : null;
      branch = branchResult.ok ? branchResult.stdout || null : null;
      if (tracked === true && uncommitted === false && upstream.ok) {
        const ahead = await gitRead(repoRoot, ['rev-list', '--count', '@{upstream}..HEAD']);
        pushed = ahead.ok ? Number(ahead.stdout) === 0 : null;
      }
    }
  }

  const revision = state?.revision ?? 0;
  const writtenRevision = state?.writtenRevision ?? 0;
  // Only an owed write is on its way: the mirror sweep never rewrites files that went missing.
  const snapshotState =
    revision > writtenRevision ? 'updating' : filesExist && revision > 0 ? 'written' : 'missing';
  return c.json({
    revision,
    writtenRevision,
    snapshotState,
    snapshotWritten: snapshotState === 'written',
    lastError: state?.lastError ?? null,
    filesExist,
    gitAvailable,
    tracked,
    uncommitted,
    committed: filesExist && tracked === true && uncommitted === false,
    pushed,
    branch,
    hasOrigin,
    originUrl,
  });
});

async function findOpenPlanMerge(
  repositoryId: string,
  db: Pick<ReturnType<typeof getDb>, 'query'> = getDb(),
) {
  return db.query.tasks.findFirst({
    where: and(
      eq(schema.tasks.repositoryId, repositoryId),
      eq(schema.tasks.type, 'plan_merge'),
      inArray(schema.tasks.status, [...PLAN_MERGE_LIVE_STATUSES]),
    ),
    columns: { id: true, userId: true, status: true, cliProviderId: true, createdAt: true },
  });
}

function latestPlanMergeOutcome(
  repositoryId: string,
  db: Pick<ReturnType<typeof getDb>, 'query'> = getDb(),
) {
  return db.query.tasks.findFirst({
    where: and(
      eq(schema.tasks.repositoryId, repositoryId),
      eq(schema.tasks.type, 'plan_merge'),
      inArray(schema.tasks.status, ['failed', 'completed']),
    ),
    orderBy: [
      desc(sql`coalesce(${schema.tasks.completedAt}, ${schema.tasks.createdAt})`),
      desc(schema.tasks.createdAt),
      desc(schema.tasks.id),
    ],
    columns: { id: true, status: true, createdAt: true, completedAt: true },
  });
}

/** This repository's latest merge that is still failed, whatever ended after it. */
function latestFailedPlanMerge(
  repositoryId: string,
  db: Pick<ReturnType<typeof getDb>, 'query'> = getDb(),
) {
  return db.query.tasks.findFirst({
    where: and(
      eq(schema.tasks.repositoryId, repositoryId),
      eq(schema.tasks.type, 'plan_merge'),
      eq(schema.tasks.status, 'failed'),
    ),
    orderBy: [
      desc(sql`coalesce(${schema.tasks.completedAt}, ${schema.tasks.createdAt})`),
      desc(schema.tasks.createdAt),
      desc(schema.tasks.id),
    ],
    columns: { id: true, status: true, createdAt: true, completedAt: true },
  });
}

async function refuseWhileMergeOpen(repositoryId: string): Promise<void> {
  const open = await findOpenPlanMerge(repositoryId);
  if (open) {
    throw new HttpError(
      409,
      'A merge conversation is open for this repository — finish or discard it first',
      'plan_merge_open',
    );
  }
}

planRoutes.post('/:id/plan/snapshot/save', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = planSnapshotSaveRequestSchema.parse(await readOptionalJsonObject(c.req));
  // A merge conversation owns the scratch worktree and is the thing that will land
  // the remote; saving underneath it would race its checkout.
  await refuseWhileMergeOpen(repositoryId);
  await admitUnderFence(getDb());
  try {
    return c.json(
      await savePlanMirror({
        repositoryId,
        userId,
        push: body.push,
        ...(body.commitMessage ? { commitMessage: body.commitMessage } : {}),
      }),
    );
  } catch (err) {
    throw new HttpError(
      409,
      err instanceof Error ? scrubErrorPaths(err) : 'Could not save the plan snapshot',
      'plan_snapshot_save_failed',
    );
  }
});

/** The one direction that reads the repository into the database: fast-forward
 *  the checkout, then reconcile the committed snapshot onto the local plan.
 *
 *  Additive — a node that exists only here is KEPT and reported, never deleted,
 *  because "someone added it locally" and "the other side removed it" look
 *  identical from the snapshot and only one of those is reversible. */
planRoutes.post('/:id/plan/snapshot/pull', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  await refuseWhileMergeOpen(repositoryId);
  await admitUnderFence(getDb());
  try {
    return c.json(await pullPlanMirror({ repositoryId, userId }));
  } catch (err) {
    throw new HttpError(
      409,
      err instanceof Error ? scrubErrorPaths(err) : 'Could not pull the plan snapshot',
      'plan_snapshot_pull_failed',
    );
  }
});

/** Hierarchy only — id, title, status, parentage. Feeds the tree view, which the
 *  user asked to show no edges. */
planRoutes.get('/:id/plan/tree', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  const db = getDb();
  // This route deliberately served no edges: the tree shows hierarchy only. It
  // has to load them now, because whether a node is blocked is a function of
  // them — one indexed query against the biggest payload, rather than a tree
  // that renders every node as ready.
  const [skeletons, edges, touched] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanEdges(db, repositoryId),
    loadPlanTouchedTasks(db, repositoryId),
  ]);
  const derived = computePlanSequence(skeletons, edges, touched);
  return c.json({
    nodes: toNodeViews(skeletons, derived).map((n) => ({
      id: n.id,
      parentId: n.parentId,
      title: n.title,
      kind: n.kind,
      status: n.status,
      rolledStatus: n.rolledStatus,
      taskable: n.taskable,
      directChildren: n.directChildren,
      totalDescendants: n.totalDescendants,
      sequence: n.sequence,
      // The count, not the blockers: this payload is the WHOLE plan (2743 nodes
      // on the dev install) and the detail read already carries the list for
      // the one node a person is looking at.
      blockedCount: n.blockedBy.length,
      driftedTasks: n.driftedTasks,
    })),
  });
});

/**
 * Unread assistant turns per node, for the badges on the tree, the tiles and
 * the Chat tab.
 *
 * Its own endpoint rather than a field on the tree: the tree, the node detail
 * and the overview are three separate calls that all build from the same node
 * views, so threading a count through them would cost three aggregates per
 * refresh and change a type the worker shares. One map serves all three
 * surfaces.
 *
 * Counts are NOT rolled up to ancestors. A badge on a parent tells the user
 * something is unread somewhere beneath it and leaves them to search a subtree
 * for it; a badge only where the reply actually landed is a destination.
 */
planRoutes.get('/:id/plan/unread', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  const rows = await getDb()
    .select({
      nodeId: schema.planNodeMessages.nodeId,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.planNodeMessages)
    .innerJoin(schema.planNodes, eq(schema.planNodes.id, schema.planNodeMessages.nodeId))
    .leftJoin(
      schema.userPlanNodeReads,
      and(
        eq(schema.userPlanNodeReads.nodeId, schema.planNodeMessages.nodeId),
        eq(schema.userPlanNodeReads.userId, userId),
      ),
    )
    .where(
      and(
        eq(schema.planNodes.repositoryId, repositoryId),
        // The user's own turns are not news to them.
        eq(schema.planNodeMessages.role, 'assistant'),
        // No read row means nothing has been read, so every turn counts — the
        // honest reading for a chat that has never been opened.
        sql`(${schema.userPlanNodeReads.lastReadAt} is null or ${schema.planNodeMessages.createdAt} > ${schema.userPlanNodeReads.lastReadAt})`,
      ),
    )
    .groupBy(schema.planNodeMessages.nodeId);

  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.nodeId] = row.n;
  return c.json({ counts });
});

/** Mark one node's chat read up to now. Idempotent; re-reading just moves the
 *  stamp forward. */
planRoutes.put('/:id/plan/nodes/:nodeId/read', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  const nodeId = c.req.param('nodeId');
  await requireNode(repositoryId, nodeId);
  const lastReadAt = new Date();
  await getDb()
    .insert(schema.userPlanNodeReads)
    .values({ userId, nodeId, lastReadAt })
    .onConflictDoUpdate({
      target: [schema.userPlanNodeReads.userId, schema.userPlanNodeReads.nodeId],
      set: { lastReadAt },
    });
  return c.json({ ok: true, lastReadAt: lastReadAt.toISOString() });
});

planRoutes.get('/:id/plan/search', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  const q = (c.req.query('q') ?? '').trim().toLowerCase();
  if (q.length < 2) return c.json({ matches: [] });

  const db = getDb();
  const [skeletons, nodes, edges, touched] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanNodes(db, repositoryId),
    loadPlanEdges(db, repositoryId),
    loadPlanTouchedTasks(db, repositoryId),
  ]);
  const bodyById = new Map(nodes.map((n) => [n.id, n.body ?? '']));
  const hits = skeletons.filter(
    (n) => n.title.toLowerCase().includes(q) || bodyById.get(n.id)!.toLowerCase().includes(q),
  );
  // The breadcrumb ships with each hit so the UI can jump straight to a match at
  // depth 6 without walking the tree a level at a time to get there.
  return c.json({
    matches: toNodeViews(hits, computePlanSequence(skeletons, edges, touched)).map((n) => ({
      ...n,
      body: null,
      ancestry: ancestryOf(skeletons, n.id).map((a) => ({ id: a.id, title: a.title })),
    })),
  });
});

/**
 * Every node that could be started right now, lowest build number first.
 *
 * Served in the EXACT shape `/plan/search` returns, breadcrumb included, because
 * it is the same job — a filtered view of the canvas — and the page already
 * renders that shape in both the grid and the tree. A different shape would have
 * bought a second rendering path for no difference the user can see.
 *
 * No `requirePlanCanvasEnabled()`, matching the overview: turning the canvas off
 * stops new plan work, it does not hide a plan someone already made.
 */
planRoutes.get('/:id/plan/ready', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  const db = getDb();
  const [skeletons, edges, touched, openTaskNodeIds] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanEdges(db, repositoryId),
    loadPlanTouchedTasks(db, repositoryId),
    loadOpenTaskNodeIds(repositoryId),
  ]);
  const derived = computePlanSequence(skeletons, edges, touched);
  const { readyIds } = computePlanReady(skeletons, derived, openTaskNodeIds);

  const byId = new Map(skeletons.map((n) => [n.id, n]));
  const shown = readyIds.slice(0, PLAN_READY_LIST_LIMIT).flatMap((id) => {
    const node = byId.get(id);
    return node ? [node] : [];
  });
  return c.json({
    matches: toNodeViews(shown, derived).map((n) => ({
      ...n,
      body: null,
      ancestry: ancestryOf(skeletons, n.id).map((a) => ({ id: a.id, title: a.title })),
    })),
    total: readyIds.length,
    capped: readyIds.length > PLAN_READY_LIST_LIMIT,
  });
});

/** One node in full: body, children, edges, code links, linked tasks, breadcrumb. */
planRoutes.get('/:id/plan/nodes/:nodeId', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  const nodeId = c.req.param('nodeId');
  const db = getDb();
  const node = await requireNode(repositoryId, nodeId);
  const [skeletons, edges, touched] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanEdges(db, repositoryId),
    loadPlanTouchedTasks(db, repositoryId),
  ]);
  const children = skeletons.filter((n) => n.parentId === nodeId);
  const derived = computePlanSequence(skeletons, edges, touched);
  const titleById = new Map(skeletons.map((n) => [n.id, n.title]));

  const codeLinks = await db
    .select()
    .from(schema.planNodeCodeLinks)
    .where(eq(schema.planNodeCodeLinks.nodeId, nodeId))
    .orderBy(asc(schema.planNodeCodeLinks.repoPath));

  const tasks = await db
    .select({
      taskId: schema.planNodeTasks.taskId,
      title: schema.tasks.title,
      status: schema.tasks.status,
      deadAt: schema.tasks.deadAt,
      pausedAt: schema.tasks.pausedAt,
      type: schema.tasks.type,
      createdAt: schema.tasks.createdAt,
    })
    .from(schema.planNodeTasks)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.planNodeTasks.taskId))
    .where(eq(schema.planNodeTasks.nodeId, nodeId))
    .orderBy(asc(schema.tasks.createdAt));

  // Containers above this node that are themselves waiting. `blockedBy` is
  // direct-only by design, so without this a leaf under a blocked component
  // renders as ready and gives no hint why the plan is not offering it. Reported
  // rather than enforced: the create-task gate stays direct-only, so this is the
  // explanation, not a refusal.
  const ancestorBlockers = ancestryOf(skeletons, nodeId)
    .filter((a) => a.id !== nodeId && derived.blockedById.has(a.id))
    .map((a) => ({
      ancestor: { nodeId: a.id, sequence: derived.sequenceById.get(a.id) ?? 0, title: a.title },
      blockers: derived.blockedById.get(a.id) ?? [],
    }));

  return c.json({
    node: toNodeViews([node], derived, new Map([[node.id, node.body]]))[0],
    advisoryTask:
      (await loadOpenPlanAdvisories(db, repositoryId)).find((t) => t.nodeId === nodeId) ?? null,
    ancestry: ancestryOf(skeletons, nodeId).map((a) => ({ id: a.id, title: a.title })),
    ancestorBlockers,
    children: toNodeViews(children, derived),
    edges: toEdgeViews(edges.filter((e) => e.fromNodeId === nodeId || e.toNodeId === nodeId)).map(
      (e) => ({
        ...e,
        fromTitle: titleById.get(e.fromNodeId) ?? null,
        toTitle: titleById.get(e.toNodeId) ?? null,
      }),
    ),
    codeLinks,
    tasks: tasks.map((t) => ({ ...t, createdAt: t.createdAt.toISOString() })),
  });
});

planRoutes.get('/:id/plan/nodes/:nodeId/messages', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  await requireNode(repositoryId, nodeId);
  const db = getDb();
  // Left join: a turn from before the provider was recorded, or one whose
  // provider has since been deleted, still belongs in the transcript — it just
  // cannot say which CLI wrote it.
  const rows = await db
    .select({
      id: schema.planNodeMessages.id,
      nodeId: schema.planNodeMessages.nodeId,
      taskId: schema.planNodeMessages.taskId,
      role: schema.planNodeMessages.role,
      body: schema.planNodeMessages.body,
      patchJson: schema.planNodeMessages.patchJson,
      createdAt: schema.planNodeMessages.createdAt,
      cliLabel: schema.cliProviders.label,
    })
    .from(schema.planNodeMessages)
    .leftJoin(
      schema.cliProviders,
      eq(schema.cliProviders.id, schema.planNodeMessages.cliProviderId),
    )
    .where(eq(schema.planNodeMessages.nodeId, nodeId))
    .orderBy(asc(schema.planNodeMessages.createdAt));

  // The state of each conversation these messages belong to. Sent with the
  // transcript rather than fetched per task by the client: the chat panel needs
  // it for EVERY group it renders, and one join beats a request per group.
  const taskIds = [...new Set(rows.map((m) => m.taskId).filter((id): id is string => id !== null))];
  const conversations =
    taskIds.length === 0
      ? []
      : (
          await db
            .select({
              taskId: schema.tasks.id,
              status: schema.tasks.status,
              completedAt: schema.tasks.completedAt,
            })
            .from(schema.tasks)
            .where(inArray(schema.tasks.id, taskIds))
        ).map((t) => ({
          taskId: t.taskId,
          status: t.status,
          completedAt: t.completedAt ? t.completedAt.toISOString() : null,
        }));

  return c.json({
    messages: rows.map((m) => ({
      id: m.id,
      nodeId: m.nodeId,
      taskId: m.taskId,
      role: m.role,
      body: m.body,
      patch: (m.patchJson ?? null) as PlanPatch | null,
      cliLabel: m.cliLabel ?? null,
      createdAt: m.createdAt.toISOString(),
    })),
    conversations,
  });
});

/** The transitive affected set, plus the mermaid source the detail panel and
 *  gate 1 both render. The cap is reported in the payload, never applied
 *  silently — a short list read as "nothing else is affected" is the failure
 *  mode this whole view exists to prevent. */
planRoutes.get('/:id/plan/impact/:nodeId', async (c) => {
  const { repositoryId } = await requireOwnedRepo(c);
  const nodeId = c.req.param('nodeId');
  const db = getDb();
  await requireNode(repositoryId, nodeId);

  const [skeletons, edges] = await Promise.all([
    loadPlanSkeletons(db, repositoryId),
    loadPlanEdges(db, repositoryId),
  ]);
  // Absent means the VIEW's default radius, not the walk's safety cap. One hop
  // reaches a median of 3 nodes on a real plan and two reach 130 — a transitive
  // answer is "essentially the whole plan", which answers nothing. Deeper is
  // available, but asked for.
  const depthParam = Number(c.req.query('maxDepth'));
  const impact = computeImpact([nodeId], edges, {
    maxDepth:
      Number.isFinite(depthParam) && depthParam > 0 ? depthParam : IMPACT_DEFAULT_VIEW_DEPTH,
  });
  const titleById = new Map(skeletons.map((n) => [n.id, n.title]));
  const byId = new Map(skeletons.map((n) => [n.id, n]));

  const diagram = renderImpactMermaid(impact, titleById);

  const affectedIds = impact.hops.map((h) => h.nodeId);
  const codeLinks = affectedIds.length
    ? await db
        .select()
        .from(schema.planNodeCodeLinks)
        .where(eq(schema.planNodeCodeLinks.repositoryId, repositoryId))
    : [];

  return c.json({
    origin: { id: nodeId, title: titleById.get(nodeId) ?? null },
    hops: impact.hops.map((h) => ({
      ...h,
      title: titleById.get(h.nodeId) ?? null,
      status: byId.get(h.nodeId)?.status ?? null,
    })),
    truncated: impact.truncated,
    mermaid: diagram.source,
    // What the picture had to leave out, so the panel can say so rather than
    // letting a bounded diagram read as the whole answer.
    mermaidOmitted: diagram.omitted,
    codeLinks: codeLinks.filter((l) => l.nodeId === nodeId || affectedIds.includes(l.nodeId)),
  });
});

/* ------------------------------------------------------------------ */
/* Writes — all through applyPlanPatch                                 */
/* ------------------------------------------------------------------ */

planRoutes.post('/:id/plan/nodes', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = createPlanNodeRequestSchema.parse(await c.req.json());
  const db = getDb();

  // parentId absent means "the root" only when there is no plan yet; otherwise a
  // node with no stated parent would try to create a second root, which the
  // applier rejects. Defaulting to the existing root is what the UI means by
  // "add a top-level component".
  let parentRef: string | null = body.parentId ?? null;
  if (body.parentId === undefined) {
    const root = await findPlanRoot(db, repositoryId);
    parentRef = root?.id ?? null;
  }
  if (parentRef === null) await refuseRootChangeDuringClarify(repositoryId);

  try {
    const res = await applyPlanPatch(
      db,
      {
        ops: [
          {
            op: 'upsert',
            nodeRef: 'new',
            parentRef,
            title: body.title,
            ...(body.kind ? { kind: body.kind } : {}),
            ...(body.body !== undefined ? { body: body.body } : {}),
            ...(body.taskable !== undefined ? { taskable: body.taskable } : {}),
          },
        ],
      },
      { repositoryId, origin: 'user' },
    );
    const created = res.created[0]!;
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    return c.json({ node: await loadPlanNode(db, repositoryId, created) }, 201);
  } catch (err) {
    planError(err);
  }
});

planRoutes.patch('/:id/plan/nodes/:nodeId', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  const body = updatePlanNodeRequestSchema.parse(await c.req.json());
  const db = getDb();
  await requireNode(repositoryId, nodeId);

  try {
    await applyPlanPatch(
      db,
      {
        ops: [
          {
            op: 'upsert',
            nodeRef: nodeId,
            expectedVersion: body.expectedVersion,
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.body !== undefined ? { body: body.body } : {}),
            ...(body.kind !== undefined ? { kind: body.kind } : {}),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.taskable !== undefined ? { taskable: body.taskable } : {}),
            ...(body.parentId !== undefined ? { parentRef: body.parentId } : {}),
            ...(body.ordinal !== undefined ? { ordinal: body.ordinal } : {}),
          },
        ],
      },
      { repositoryId, origin: 'user' },
    );
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    return c.json({ node: await loadPlanNode(db, repositoryId, nodeId) });
  } catch (err) {
    planError(err);
  }
});

planRoutes.post('/:id/plan/nodes/:nodeId/resolution', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  const request = resolvePlanNodeRequestSchema.parse(await c.req.json());
  const node = await requireNode(repositoryId, nodeId);
  const action = humanPlanAction(node);
  if (!action) throw new HttpError(400, 'This plan item does not need a human resolution');
  const body = appendPlanAnswer(node.body, action, request.answer);
  if (body.length > 200_000)
    throw new HttpError(400, 'The description and answer together exceed 200,000 characters');
  const db = getDb();
  try {
    await applyPlanPatch(
      db,
      {
        ops: [
          {
            op: 'upsert',
            nodeRef: nodeId,
            expectedVersion: request.expectedVersion,
            body,
            status: request.status,
          },
        ],
      },
      { repositoryId, origin: 'user' },
    );
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    return c.json({ node: await loadPlanNode(db, repositoryId, nodeId) });
  } catch (err) {
    planError(err);
  }
});

/**
 * Delete the whole plan for a repository.
 *
 * Destructive and effectively irreversible: every node, edge, code link, chat
 * transcript and read marker goes with it. The one recovery path is the
 * COMMITTED `.haive-data/plan.json` — `importPlanMirror` recreates nodes with
 * their original ids on a fresh clone — which is why the mirror is removed here
 * too, and why a failure to remove it is reported rather than swallowed.
 *
 * PLAN_CANVAS_ENABLED is deliberately NOT consulted. That switch refuses NEW
 * plan work while leaving existing plans readable and editable; removing one a
 * user no longer wants is the most editable thing there is, and refusing here
 * would strand a plan the user cannot get rid of.
 */
planRoutes.delete('/:id/plan', async (c) => {
  const { userId, repositoryId, repo } = await requireOwnedRepo(c);
  const db = getDb();

  const loadOpenTasks = (handle: DbOrTx) =>
    handle
      .select({ id: schema.tasks.id, title: schema.tasks.title, type: schema.tasks.type })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.repositoryId, repositoryId),
          inArray(schema.tasks.type, [...PLAN_DELETE_BLOCKING_TYPES]),
          notInArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
        ),
      );

  const openTasks = await loadOpenTasks(db);
  const body = await readOptionalJsonObject(c.req);
  const confirmation = { confirm: body.confirm, repoName: repo.name };
  const refuse = (refusal: PlanDeleteRefusal) =>
    c.json(
      {
        error: refusal.message,
        code: refusal.code,
        ...(refusal.tasks ? { tasks: refusal.tasks } : {}),
      },
      refusal.status,
    );
  const refusal = planDeleteRefusal({ ...confirmation, openTasks });
  if (refusal) return refuse(refusal);

  const root = await findPlanRoot(db, repositoryId);
  if (!root) return c.json({ deletedNodes: 0, mirrorRemoved: true });

  return withAdmittedCheckoutMutation(db, repositoryId, userId, async (owner) => {
    const result = await db
      .transaction(async (tx) => {
        // A task can commit while the caller is still sending the confirmation.
        // Hold the creators' key from the decisive check through the delete commit.
        await boundedLockWait(
          tx,
          () => lockRepositoryTasksKey(tx, repositoryId),
          TASK_START_LOCK_TIMEOUT_MS,
        );
        const refusal = planDeleteRefusal({ ...confirmation, openTasks: await loadOpenTasks(tx) });
        if (refusal) return { refusal };

        // Through applyPlanPatch like every other write; the subtree goes by the
        // parent_id cascade. No expectedVersion: the user is deleting the whole
        // plan, so a concurrent edit to one node does not change their intent, and a
        // CAS race is retried boundedly against that same root, never a replacement plan.
        // Each attempt rolls back only its savepoint on conflict, retaining the task key.
        return retryPlanConflict(() =>
          applyPlanPatch(
            tx,
            { ops: [{ op: 'delete', nodeRef: root.id }] },
            { repositoryId, origin: 'user' },
          ),
        );
      })
      .catch(planError);
    if ('refusal' in result) return refuse(result.refusal);
    await enqueuePlanMirrorRefresh(repositoryId, userId);

    // Mirror second: the database is the source of truth and these files are
    // derived from it. A file that is already gone is success. A file that
    // cannot be removed is REPORTED — it is the path by which a deleted plan
    // comes back on the next clone.
    let mirrorRemoved = true;
    try {
      const repoRoot = await resolveRepoRoot(db, userId, repositoryId);
      for (const rel of [HAIVE_DATA_FILES.plan, HAIVE_DATA_FILES.planMarkdown]) {
        assertCheckoutMutationOwner(owner);
        await removeNoFollow(repoRoot, rel);
      }
    } catch (err) {
      assertCheckoutMutationOwner(owner);
      mirrorRemoved = false;
      logger.warn({ err, repositoryId }, 'plan mirror removal failed after plan delete');
    }

    return c.json({ deletedNodes: result.deleted.length, mirrorRemoved });
  });
});

planRoutes.delete('/:id/plan/nodes/:nodeId', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  const db = getDb();
  await requireNode(repositoryId, nodeId);
  if ((await findPlanRoot(db, repositoryId))?.id === nodeId) {
    await refuseRootChangeDuringClarify(repositoryId);
  }
  try {
    const res = await retryPlanConflict(() =>
      applyPlanPatch(
        db,
        { ops: [{ op: 'delete', nodeRef: nodeId }] },
        { repositoryId, origin: 'user' },
      ),
    );
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    return c.json({ deleted: res.deleted });
  } catch (err) {
    planError(err);
  }
});

planRoutes.post('/:id/plan/edges', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = createPlanEdgeRequestSchema.parse(await c.req.json());
  const db = getDb();
  try {
    await applyPlanPatch(
      db,
      {
        ops: [
          {
            op: 'link',
            fromRef: body.fromNodeId,
            toRef: body.toNodeId,
            kind: body.kind,
            ...(body.note !== undefined ? { note: body.note } : {}),
          },
        ],
      },
      { repositoryId, origin: 'user' },
    );
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    const edges = await loadPlanEdges(db, repositoryId);
    const created = edges.find(
      (e) =>
        e.fromNodeId === body.fromNodeId && e.toNodeId === body.toNodeId && e.kind === body.kind,
    );
    return c.json({ edge: created ?? null }, 201);
  } catch (err) {
    planError(err);
  }
});

planRoutes.delete('/:id/plan/edges/:edgeId', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const edgeId = c.req.param('edgeId');
  const db = getDb();
  const [edge] = await db
    .select()
    .from(schema.planNodeEdges)
    .where(
      and(eq(schema.planNodeEdges.id, edgeId), eq(schema.planNodeEdges.repositoryId, repositoryId)),
    )
    .limit(1);
  if (!edge) throw new HttpError(404, 'Plan link not found');
  try {
    await applyPlanPatch(
      db,
      {
        ops: [{ op: 'unlink', fromRef: edge.fromNodeId, toRef: edge.toNodeId, kind: edge.kind }],
      },
      { repositoryId, origin: 'user' },
    );
    await enqueuePlanMirrorRefresh(repositoryId, userId);
    return c.json({ deleted: edgeId });
  } catch (err) {
    planError(err);
  }
});

/* ------------------------------------------------------------------ */
/* Task spawning                                                       */
/* ------------------------------------------------------------------ */

/** Validate the caller's chosen provider, or fall back to an ENABLED one the user already ran:
 *  this repo's latest task, else their latest task anywhere, else their oldest enabled provider,
 *  so a plan task started from a button lands on the CLI the person actually uses. The two plan
 *  pickers in the web preselect from `GET /:id/plan/build/clis`, which calls this with no pick.
 *  Null is a legitimate answer: the dispatcher resolves a provider per step anyway. */
async function resolveProvider(
  userId: string,
  repositoryId: string,
  cliProviderId?: string,
): Promise<string | null> {
  const db = getDb();
  if (cliProviderId) {
    // A disabled provider is refused here rather than dispatched: the plan task would park on
    // it until it is enabled again.
    await loadUsableProvider(db, userId, cliProviderId);
    return cliProviderId;
  }
  const candidates = await db.query.cliProviders.findMany({
    where: and(eq(schema.cliProviders.userId, userId), eq(schema.cliProviders.enabled, true)),
    columns: { id: true, name: true, enabled: true, createdAt: true },
  });
  const museAllowed = await canUseMuseCode(userId, (key) => configService.getFresh(key));
  const enabled = candidates.filter((p) => p.name !== 'muse-code' || museAllowed);
  const fallback = resolveDefaultCliProvider(enabled, museAllowed);
  if (!fallback) return null;
  const enabledIds = enabled.map((provider) => provider.id);
  for (const scope of [eq(schema.tasks.repositoryId, repositoryId), undefined]) {
    const lastUsed = await db.query.tasks.findFirst({
      where: and(
        eq(schema.tasks.userId, userId),
        scope,
        inArray(schema.tasks.cliProviderId, enabledIds),
      ),
      orderBy: [desc(schema.tasks.createdAt)],
      columns: { cliProviderId: true },
    });
    if (lastUsed?.cliProviderId) return lastUsed.cliProviderId;
  }
  return fallback.id;
}

/** The CLIs the plan starter preselects: the one a build would plan on, and the questioner this
 *  user last picked, while it is still enabled. */
planRoutes.get('/:id/plan/build/clis', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  const db = getDb();
  const planner = await resolveProvider(userId, repositoryId);
  const saved = await db.query.userStepCliRolePreferences.findFirst({
    where: and(
      eq(schema.userStepCliRolePreferences.userId, userId),
      eq(schema.userStepCliRolePreferences.stepId, PLAN_CLARIFY_STEP_ID),
      eq(schema.userStepCliRolePreferences.role, 'questioner'),
    ),
    columns: { cliProviderId: true },
  });
  const questioner = saved?.cliProviderId
    ? await db.query.cliProviders.findFirst({
        where: and(
          eq(schema.cliProviders.id, saved.cliProviderId),
          eq(schema.cliProviders.userId, userId),
          eq(schema.cliProviders.enabled, true),
        ),
        columns: { id: true, name: true },
      })
    : undefined;
  const questionerAllowed =
    questioner?.name !== 'muse-code' ||
    (await canUseMuseCode(userId, (key) => configService.getFresh(key)));
  return c.json({
    plannerCliProviderId: planner,
    questionerCliProviderId: (questionerAllowed ? questioner?.id : null) ?? planner,
  });
});

planRoutes.post('/:id/plan/build', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId, repo } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = planBuildRequestSchema.parse(await c.req.json());
  // A deferred start exists to let attachments land first, and they land in the
  // repo's uploads dir — the same requirement the attachments route enforces,
  // checked here so the user is told before a task is created rather than after
  // the first upload 409s.
  if (body.deferStart && isReadOnlyLocalRepo(repo)) {
    throw new HttpError(409, 'Attachments are not supported for read-only local repositories');
  }
  if (body.deferStart && !repo.storagePath) {
    throw new HttpError(409, 'This repository is not ready for uploads yet');
  }
  const cliProviderId = await resolveProvider(userId, repositoryId, body.cliProviderId);
  const clarify = body.mode === 'greenfield' ? body.clarify !== false : body.clarify === true;
  if (clarify && (await findPlanRoot(getDb(), repositoryId))) {
    throw new HttpError(
      409,
      'This repository already has a plan. Clarifying questions shape a new one; use the plan chat to change an existing plan.',
    );
  }
  // Checked before the task exists: the seed below runs after its row is written.
  const questioner = clarify ? body.questionerCliProviderId : undefined;
  if (questioner) await loadUsableProvider(getDb(), userId, questioner);
  const taskId = await spawnPlanTask({
    userId,
    repositoryId,
    type: 'plan_build',
    expectedAttachmentCount: body.deferStart ? (body.expectedAttachmentCount ?? null) : null,
    title: body.title?.trim() || `Build plan: ${repo.name}`,
    description: body.description,
    // `planBuildDeferred` records HOW the task was created and never changes;
    // whether it has since started is `tasks.status`, which is the column that
    // actually proves it. The UI's Start affordance keys on the status.
    metadata: {
      planBuildMode: body.mode,
      ...(body.deferStart ? { planBuildDeferred: true } : {}),
      ...(clarify ? { planClarify: true } : {}),
    },
    cliProviderId,
    ignoreSavedStepClis: Boolean(body.cliProviderId),
    // The questioner is its own seat, so its pick is a step choice and is remembered for the
    // next build; the planner is the task's own CLI.
    ...(questioner
      ? {
          seed: (taskId: string, tx: DbTx) =>
            writeStepCliChoice(tx, {
              userId,
              taskId,
              stepId: PLAN_CLARIFY_STEP_ID,
              role: 'questioner',
              cliProviderId: questioner,
              requestedEffort: null,
              remember: true,
            }),
        }
      : {}),
    // Uploads cannot ride a seed hook: the api cannot know whether they all arrive.
    // The row is created unstarted and the client finalizes with `start` after the uploads —
    // which keeps the invariant the seed hook existed for (the files are on disk
    // before the worker's first detect) without pretending to own the transfer.
    ...(body.deferStart ? { enqueue: false } : {}),
  });
  return c.json({ taskId, deferred: body.deferStart === true }, 201);
});

/** Order an existing plan. Its own endpoint for the same reason the other plan
 *  task types have theirs: it needs a repository the generic create-task form
 *  has no field for. */
planRoutes.post('/:id/plan/sequence', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId, repo } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = planSequenceRequestSchema.parse(await readOptionalJsonObject(c.req));
  if ((body.contextArm !== undefined || body.singleWave) && c.get('userRole') !== 'admin') {
    throw new HttpError(403, 'Admin access required for sequence context experiments');
  }
  const requirePlan = async (reader: DbOrTx) => {
    if (!(await findPlanRoot(reader, repositoryId))) {
      throw new HttpError(409, 'This repository has no plan to order yet');
    }
  };
  await requirePlan(getDb());
  const cliProviderId = await resolveProvider(userId, repositoryId, body.cliProviderId);
  const { taskId, created } = await getDb().transaction(async (tx) => {
    await admitNewWork(tx);
    // The overview can be stale in either tab. Hold the repository key from the
    // open-task read through the commit that makes the new queued task visible.
    await boundedLockWait(
      tx,
      () => lockRepositoryTasksKey(tx, repositoryId),
      TASK_START_LOCK_TIMEOUT_MS,
    );
    // A whole-plan delete may have committed while Order waited for this key.
    await requirePlan(tx);
    const existing = await findOpenPlanSequence(repositoryId, tx);
    if (existing) return { taskId: existing.id, created: false };
    const spawned = await spawnPlanTask({
      db: tx,
      userId,
      repositoryId,
      type: 'plan_sequence',
      title: `Order plan: ${repo.name}`,
      metadata: {
        ...(body.contextArm ? { sequenceContextArm: body.contextArm } : {}),
        ...(body.singleWave ? { sequenceSingleWave: true } : {}),
      },
      cliProviderId,
      ignoreSavedStepClis: Boolean(body.cliProviderId),
    });
    return { taskId: spawned, created: true };
  });
  if (created) await enqueueStart(taskId, userId);
  return c.json({ taskId }, 201);
});

/**
 * Resolve a conflicted pull, as a conversation.
 *
 * Only reached when save/pull could not integrate the remote themselves — they merge
 * whatever they can, and auto-resolve the mirror's own two files, so what is left
 * here is a genuine two-sided decision.
 */
planRoutes.post('/:id/plan/merge', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId, repo } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const body = planMergeStartRequestSchema.parse(await readOptionalJsonObject(c.req));
  const cliProviderId = await resolveProvider(userId, repositoryId, body.cliProviderId);
  // Under the lock a Save/Pull integration and a cancel's discard take around the scratch worktree.
  const result = await getDb().transaction(async (tx) => {
    await admitNewWork(tx);
    await boundedLockWait(tx, () => lockPlanMerge(tx, repositoryId), TASK_START_LOCK_TIMEOUT_MS);
    // One live merge worktree per repository. A second conversation would build its
    // own on top of the first one's and neither could land.
    if (await findOpenPlanMerge(repositoryId, tx)) {
      throw new HttpError(
        409,
        'A merge conversation is already open for this repository',
        'plan_merge_open',
      );
    }
    const root = repo.storagePath ?? repo.localPath;
    const refusal = root && (await planScratchRefusal(tx, repositoryId, root));
    if (refusal) return refusal;
    return spawnPlanTask({
      db: tx,
      userId,
      repositoryId,
      type: 'plan_merge',
      title: `Resolve plan merge: ${repo.name}`,
      metadata: {},
      cliProviderId,
      ignoreSavedStepClis: Boolean(body.cliProviderId),
    });
  });
  if (typeof result !== 'string') {
    // A previous discard can fail even when teardown finished. Redrive the
    // deduplicated job after releasing the lock so it checks the sandboxes again.
    if (result.reason === 'plan_merge_cancelled') await enqueueCancelJob(result.taskId, userId);
    throw new PlanMergeConflictError(result);
  }
  const taskId = result;
  await enqueueStart(taskId, userId);
  return c.json({ taskId }, 201);
});

/** The live conversation and the latest unresolved failure. Completion time orders
 *  outcomes: an older conversation retried later can fail after a newer one succeeded.
 *  A cancellation does not resolve a failure, and message copy never determines state. */
planRoutes.get('/:id/plan/merge', async (c) => {
  const { repositoryId, repo } = await requireOwnedRepo(c);
  const [task, latestOutcome] = await Promise.all([
    findOpenPlanMerge(repositoryId),
    latestPlanMergeOutcome(repositoryId),
  ]);
  const failedMerge =
    latestOutcome?.status === 'failed'
      ? {
          taskId: latestOutcome.id,
          status: latestOutcome.status,
          createdAt: latestOutcome.createdAt,
          completedAt: latestOutcome.completedAt,
        }
      : null;
  if (!task) {
    const root = repo.storagePath ?? repo.localPath;
    // This poll is advisory. Only the worker decides whether the same scratch
    // can still be discarded, under the checkout lease and merge lock.
    let scratch = null;
    if (root) {
      try {
        await requireCheckoutAccess(getDb(), repositoryId, { mode: 'read' });
        scratch = await planScratchRefusal(getDb(), repositoryId, root);
      } catch (err) {
        if (!(err instanceof CheckoutUnavailableError)) throw err;
      }
    }
    // A failure on any import of the folder keeps its answer, and a merge that completed here
    // after this repository's own failure hides that failure above. Link it anyway: when the
    // answer is held only by task history, its task's Cancel is the way out, which the shared
    // notice alone would not offer. When a live merge or an owner record on the other import
    // holds it, the Cancel frees nothing but loses nothing either.
    if (!failedMerge && scratch?.reason === 'plan_merge_shared') {
      const failed = await latestFailedPlanMerge(repositoryId);
      if (failed)
        return c.json({
          merge: null,
          failedMerge: {
            taskId: failed.id,
            status: failed.status,
            createdAt: failed.createdAt,
            completedAt: failed.completedAt,
          },
          scratch,
        });
    }
    return c.json({ merge: null, failedMerge, scratch });
  }
  const rows = await getDb()
    .select({ payload: schema.taskEvents.payload, createdAt: schema.taskEvents.createdAt })
    .from(schema.taskEvents)
    .where(
      and(
        eq(schema.taskEvents.taskId, task.id),
        eq(schema.taskEvents.eventType, PLAN_MERGE_MESSAGE_EVENT),
      ),
    )
    .orderBy(asc(schema.taskEvents.createdAt));
  return c.json({
    merge: {
      taskId: task.id,
      status: task.status,
      cliProviderId: task.cliProviderId,
      createdAt: task.createdAt,
      messages: rows.map((r, i) => {
        const p = (r.payload ?? {}) as { role?: string; body?: string };
        return {
          id: `${task.id}:${i}`,
          role: p.role === 'user' ? 'user' : 'assistant',
          body: p.body ?? '',
          createdAt: r.createdAt,
        };
      }),
    },
    failedMerge,
  });
});

// A distinct endpoint keeps a stale Discard from falling through to task cancellation.
planRoutes.delete('/:id/plan/merge/unowned', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId, repo } = await requireOwnedRepo(c);
  const scratchId = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(c.req.query('scratchId'));
  await requireCheckoutAccess(getDb(), repositoryId, { mode: 'mutation' });
  await refuseWhileMergeOpen(repositoryId);
  const root = repo.storagePath ?? repo.localPath;
  const scratch = root ? await planScratchRefusal(getDb(), repositoryId, root) : null;
  if (scratch && scratch.reason !== 'plan_merge_unowned') throw new PlanMergeConflictError(scratch);
  if (!scratch || scratch.scratchId !== scratchId)
    throw new HttpError(409, 'The saved merge changed. Refresh the plan before discarding it.');
  await admitUnderFence(getDb());
  try {
    if (await discardUnownedPlanMerge({ repositoryId, userId, scratchId }))
      return c.json({ ok: true });
  } catch (err) {
    if (err instanceof QueueUnavailableError) throw err;
    logger.warn({ repositoryId, ...safeErrorDetails(err) }, 'plan merge discard did not complete');
    if (err instanceof QueueAddTimeoutError) throw new QueueOutcomeUnknownError();
    if (err instanceof HttpError) throw err;
    throw new HttpError(
      409,
      err instanceof Error
        ? scrubErrorPaths(err)
        : 'Could not confirm the discard. Refresh the plan and try again.',
      'plan_merge_discard_failed',
    );
  }
  throw new HttpError(
    409,
    'The saved merge could not be discarded. Check its status and try again.',
  );
});

/** Abandon it. Cancels the task; the worker then removes the scratch worktree unless another
 *  live conversation holds it — the checkout has not moved, so there is nothing else to undo. */
planRoutes.delete('/:id/plan/merge', async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  const taskId = c.req.query('taskId');
  const task = await findOpenPlanMerge(repositoryId);
  // A stale panel must not stop a newer conversation that opened since its last refresh.
  if (!task || (taskId !== undefined && task.id !== taskId)) {
    return c.json({ ok: true, cancelled: false });
  }
  const db = getDb();
  // The Stop comes first, as in the Cancel action; the decision is then made under the task's
  // locks, not from the read above.
  await stopActiveCliInvocations(db, task.id, { failTask: false });
  const result = await db.transaction((tx) => cancelTaskIfOpen(tx, task.id, { by: userId }));
  if (!result.cancelled) return c.json({ ok: true, cancelled: false });
  // The cancel transaction ended the pause; retain its administrator-resume audit.
  if (result.clearedPause) await auditCancelledTaskPause(db, task.id, userId, task.userId);
  await enqueueCancelJob(task.id, userId);
  return c.json({ ok: true, cancelled: true, taskId: task.id });
});

planRoutes.post('/:id/plan/nodes/:nodeId/chat', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  const body = planChatRequestSchema.parse(await c.req.json());
  const node = await requireNode(repositoryId, nodeId);
  // A chat's agent patches the whole plan, the root included, and would race the planner folding
  // the owner's answers in. The questions form's own steering box is the way to change it then.
  await refuseRootChangeDuringClarify(
    repositoryId,
    'A plan build is asking clarifying questions about this outline. Use its "Anything else the planner should know" box, or finish or cancel the build, before chatting about the plan.',
  );
  const cliProviderId = await resolveProvider(userId, repositoryId, body.cliProviderId);

  // The opening turn is recorded here rather than by the step: the step's detect
  // reads the transcript, so the message has to exist before the task starts.
  const taskId = await spawnPlanTask({
    userId,
    repositoryId,
    type: 'plan_chat',
    title: `Plan chat: ${node.title}`,
    description: body.message,
    metadata: { planNodeId: nodeId },
    cliProviderId,
    ignoreSavedStepClis: Boolean(body.cliProviderId),
    // The opening turn must be readable before the worker starts: detect()
    // derives the pending question from the transcript, and the step's skipIf
    // treats "no pending question" as nothing to answer. Inserting it after the
    // enqueue lost that race and parked the conversation on an empty form
    // without ever calling a CLI.
    seed: async (id, tx) => {
      await tx.insert(schema.planNodeMessages).values({
        nodeId,
        taskId: id,
        role: 'user',
        body: body.message,
      });
    },
  });
  return c.json({ taskId }, 201);
});

planRoutes.post('/:id/plan/nodes/:nodeId/advisory', requireNewWorkAllowed, async (c) => {
  const { userId, repositoryId } = await requireOwnedRepo(c);
  await requirePlanCanvasEnabled();
  const nodeId = c.req.param('nodeId');
  const body = planAdvisoryRequestSchema.parse(await readOptionalJsonObject(c.req));
  const node = await requireNode(repositoryId, nodeId);
  const cliProviderId = await resolveProvider(userId, repositoryId, body.cliProviderId);
  const { taskId, created } = await getDb().transaction(async (tx) => {
    await admitNewWork(tx);
    // Before the node row: a repository delete holds this key and cascades into plan_nodes.
    await boundedLockWait(
      tx,
      () => lockRepositoryTasksKey(tx, repositoryId),
      TASK_START_LOCK_TIMEOUT_MS,
    );
    // Two clicks (including from two tabs) serialize on the node, so both
    // continue the same advisory. Its row commits before any queue delivery.
    const [locked] = await boundedLockWait(
      tx,
      async () =>
        tx
          .select({ id: schema.planNodes.id })
          .from(schema.planNodes)
          .where(
            and(eq(schema.planNodes.id, nodeId), eq(schema.planNodes.repositoryId, repositoryId)),
          )
          .for('update'),
      TASK_START_LOCK_TIMEOUT_MS,
    );
    if (!locked) throw new HttpError(404, 'Plan node not found');
    const existing = (await loadOpenPlanAdvisories(tx, repositoryId)).find(
      (t) => t.nodeId === nodeId,
    );
    if (existing) return { taskId: existing.taskId, created: false };
    const spawned = await spawnPlanTask({
      db: tx,
      userId,
      repositoryId,
      type: 'advisory',
      title: `Research: ${node.title}`,
      description: body.question,
      metadata: { planNodeId: nodeId },
      cliProviderId,
      ignoreSavedStepClis: Boolean(body.cliProviderId),
    });
    return { taskId: spawned, created: true };
  });
  if (created) await enqueueStart(taskId, userId);
  else await enqueuePlanTask(taskId, userId);
  return c.json({ taskId }, 201);
});
