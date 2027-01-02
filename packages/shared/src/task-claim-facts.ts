import { randomUUID } from 'node:crypto';
import { and, eq, inArray, not, sql } from 'drizzle-orm';
import { canonicalUuid, schema, type DbTx } from '@haive/database';
import { claimReleased, liveClaimFilter } from './task-claim-live.js';
import { CLAIM_COMPONENT_ID, claimOverlap, normalizeClaimPaths } from './task-claim-paths.js';

type Claim = typeof schema.taskClaims.$inferSelect;
type Snapshot = Pick<
  Claim,
  | 'claimedAt'
  | 'expectedFiles'
  | 'actualFiles'
  | 'componentIds'
  | 'expectedFilesTruncated'
  | 'actualFilesTruncated'
>;
type Party = { taskId: string; userId: string; claimedAt: string };
type Subjects = { paths: string[]; componentIds: string[]; matchesIncomplete?: boolean };
type Address = Party & Subjects;
type Fact = Exclude<typeof schema.taskClaimEvents.$inferSelect.kind, 'announce'>;
type Edge = Pick<
  typeof schema.taskClaimDependencies.$inferSelect,
  'holderTaskId' | 'holderClaimedAt' | 'overlapFiles'
>;

// Even with JSONB separators, 160 encoded paths, 64 names and 64 UUIDs fit in 256 KiB.
// The separate delivery name array fits in 64 KiB. Never shorten a path into another file.
export const CLAIM_FACT_LIMITS = {
  paths: 160,
  pathBytes: 1024,
  components: 64,
  componentBytes: 960,
};
const INSERT_BATCH = 64;
export const fitsClaimJson = (value: string, limit: number) =>
  Buffer.byteLength(JSON.stringify(value)) <= limit;

export function boundFactSubjects(
  subjects: Subjects,
  names: Map<string, string>,
  limits = CLAIM_FACT_LIMITS,
) {
  const files = [...new Set(subjects.paths)];
  const paths = files.filter((p) => fitsClaimJson(p, limits.pathBytes)).slice(0, limits.paths);
  const ids = [...new Set(subjects.componentIds)];
  const componentIds = ids
    .filter((id) => {
      const name = names.get(id);
      return name !== undefined && fitsClaimJson(name, limits.componentBytes);
    })
    .slice(0, limits.components);
  const omitted = files.length - paths.length + ids.length - componentIds.length;
  return {
    paths,
    componentIds,
    components: componentIds.map((id) => names.get(id)!),
    matchesIncomplete: !!subjects.matchesIncomplete || omitted > 0,
    omitted,
  };
}

function union(row: Snapshot) {
  return {
    paths: normalizeClaimPaths([...row.expectedFiles, ...row.actualFiles]),
    componentIds: [
      ...new Set(row.componentIds.map(canonicalUuid).filter((id) => CLAIM_COMPONENT_ID.test(id))),
    ].sort(),
    matchesIncomplete: row.expectedFilesTruncated || row.actualFilesTruncated,
  };
}

export function claimChange(before: Snapshot | undefined, after: Snapshot) {
  const current = union(after);
  if (!before || before.claimedAt !== after.claimedAt) return { kind: 'made' as const, ...current };
  const previous = union(before);
  const paths = new Set(previous.paths),
    ids = new Set(previous.componentIds);
  const added = current.paths.filter((p) => !paths.has(p));
  const components = current.componentIds.filter((id) => !ids.has(id));
  if (!added.length && !components.length) return null;
  return {
    kind: 'grown' as const,
    paths: added,
    componentIds: components,
    matchesIncomplete: current.matchesIncomplete,
  };
}

export function matchFact(
  subjects: Subjects,
  peer: Snapshot,
  hotspots: string[],
  names: Map<string, string>,
) {
  const ids = new Set(peer.componentIds.map(canonicalUuid));
  return {
    paths: claimOverlap(subjects.paths, [...peer.expectedFiles, ...peer.actualFiles], hotspots),
    componentIds: subjects.componentIds.filter((id) => ids.has(id) && names.has(id)),
    matchesIncomplete: peer.expectedFilesTruncated || peer.actualFilesTruncated,
  };
}

export function groupProceedEdges(edges: Edge[]) {
  // The caller has already narrowed the edges to one repository.
  const groups = new Map<string, { taskId: string; claimedAt: string; paths: string[] }>();
  for (const edge of edges) {
    const key = edge.holderClaimedAt;
    const group = groups.get(key) ?? { taskId: edge.holderTaskId, claimedAt: key, paths: [] };
    group.paths.push(...edge.overlapFiles);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    paths: normalizeClaimPaths(group.paths),
  }));
}

type Delivery = typeof schema.taskClaimEventDeliveries.$inferInsert;
export async function insertClaimDeliveries(tx: DbTx, rows: Delivery[]) {
  // Take receiver FK locks in a stable order and bound parameters per statement.
  rows.sort(
    (a, b) =>
      a.receiverTaskId.localeCompare(b.receiverTaskId) || a.eventId.localeCompare(b.eventId),
  );
  for (let start = 0; start < rows.length; start += INSERT_BATCH)
    await tx
      .insert(schema.taskClaimEventDeliveries)
      .values(rows.slice(start, start + INSERT_BATCH))
      .onConflictDoNothing();
}

async function publish(
  tx: DbTx,
  repositoryId: string,
  source: Omit<Party, 'claimedAt'> & { claimedAt: string | null; matchesIncomplete?: boolean },
  kind: Fact,
  data: ReturnType<typeof boundFactSubjects>,
  names: Map<string, string>,
  addresses: Address[],
  parkId?: string,
) {
  const deliveries = addresses.map((address) => {
    const subset = boundFactSubjects(address, names);
    return {
      receiverTaskId: address.taskId,
      receiverClaimedAt: address.claimedAt,
      sameOwnerAtSend: address.userId === source.userId,
      matchedPaths: subset.paths,
      componentNames: subset.components,
      // We matched the full source list before bounding the event for storage.
      matchesIncomplete: subset.matchesIncomplete || !!source.matchesIncomplete,
      state: 'visible' as const,
    };
  });
  // A later removal and re-add is a new occurrence. An unchanged retry has no delta.
  const identity = parkId ?? (kind === 'grown' ? randomUUID() : source.claimedAt);
  const [event] = await tx
    .insert(schema.taskClaimEvents)
    .values({
      repositoryId,
      sourceTaskId: source.taskId,
      sourceUserId: source.userId,
      sourceClaimedAt: source.claimedAt,
      publicationKey: `${kind}:${repositoryId}:${identity}`,
      kind,
      parkId,
      data,
    })
    .onConflictDoNothing()
    .returning({ id: schema.taskClaimEvents.id });
  if (event)
    await insertClaimDeliveries(
      tx,
      deliveries.map((row) => ({ ...row, eventId: event.id })),
    );
}

/** Proceed already holds the step, task, park and changed edges. Read the addressed holders
 * without a late repository lock. A deleted holder has no page to receive a copy. */
export async function publishClaimProceed(
  tx: DbTx,
  repositoryId: string,
  taskId: string,
  userId: string,
  parkId: string,
  edges: (Edge & { repositoryId: string })[],
) {
  const grouped = groupProceedEdges(edges.filter((edge) => edge.repositoryId === repositoryId));
  const claim = await tx.query.taskClaims.findFirst({
    where: and(
      eq(schema.taskClaims.taskId, taskId),
      eq(schema.taskClaims.repositoryId, repositoryId),
    ),
    columns: { claimedAt: true },
  });
  const holders = new Map<string, Party>();
  for (let i = 0; i < grouped.length; i += INSERT_BATCH) {
    const rows = await tx
      .select({
        taskId: schema.tasks.id,
        userId: schema.tasks.userId,
        claimedAt: schema.taskClaims.claimedAt,
      })
      .from(schema.taskClaims)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskClaims.taskId))
      .where(
        and(
          liveClaimFilter(repositoryId),
          not(claimReleased),
          inArray(
            schema.tasks.id,
            grouped.slice(i, i + INSERT_BATCH).map((g) => g.taskId),
          ),
        ),
      );
    for (const row of rows) holders.set(row.taskId, row);
  }
  const addresses: Address[] = [];
  for (const group of grouped) {
    const holder = holders.get(group.taskId);
    if (holder?.claimedAt === group.claimedAt && group.taskId !== taskId)
      addresses.push({ ...holder, paths: group.paths, componentIds: [] });
  }
  const names = new Map<string, string>();
  const paths = normalizeClaimPaths(grouped.flatMap((g) => g.paths));
  await publish(
    tx,
    repositoryId,
    { taskId, userId, claimedAt: claim?.claimedAt ?? null },
    'proceeded',
    boundFactSubjects({ paths, componentIds: [] }, names),
    names,
    addresses,
    parkId,
  );
}

/** Link the peer's existing made fact on first contact. The current overlap may have
 * appeared later, so intersect it with the original subjects before granting a copy. */
async function linkEarlierClaims(
  tx: DbTx,
  repositoryId: string,
  receiver: Party & Snapshot,
  addresses: Address[],
  names: Map<string, string>,
) {
  const events = schema.taskClaimEvents;
  const matches = new Map(addresses.map((a) => [a.taskId, a]));
  for (let i = 0; i < addresses.length; i += INSERT_BATCH) {
    const rows = await tx
      .select({
        id: events.id,
        task: events.sourceTaskId,
        owner: events.sourceUserId,
        data: events.data,
      })
      .from(events)
      .innerJoin(
        schema.taskClaims,
        and(
          eq(schema.taskClaims.taskId, events.sourceTaskId),
          eq(schema.taskClaims.claimedAt, events.sourceClaimedAt),
          eq(schema.taskClaims.repositoryId, events.repositoryId),
        ),
      )
      .where(
        and(
          eq(events.repositoryId, repositoryId),
          eq(events.kind, 'made'),
          inArray(
            events.sourceTaskId,
            addresses.slice(i, i + INSERT_BATCH).map((a) => a.taskId),
          ),
        ),
      );
    const deliveries: Delivery[] = [];
    for (const row of rows) {
      const peer = matches.get(row.task)!;
      const paths = peer.paths.filter((p) => row.data.paths?.includes(p));
      const componentIds = peer.componentIds.filter((id) => row.data.componentIds?.includes(id));
      if (!paths.length && !componentIds.length) continue;
      const subset = boundFactSubjects(
        {
          paths,
          componentIds,
          matchesIncomplete:
            receiver.actualFilesTruncated ||
            receiver.expectedFilesTruncated ||
            row.data.matchesIncomplete === true ||
            !!peer.matchesIncomplete,
        },
        names,
      );
      deliveries.push({
        eventId: row.id,
        receiverTaskId: receiver.taskId,
        receiverClaimedAt: receiver.claimedAt,
        sameOwnerAtSend: peer.userId === receiver.userId && row.owner === receiver.userId,
        matchedPaths: subset.paths,
        componentNames: subset.components,
        matchesIncomplete: subset.matchesIncomplete,
        state: 'visible',
      });
    }
    await insertClaimDeliveries(tx, deliveries);
  }
}

export async function publishClaimFact(
  tx: DbTx,
  repositoryId: string,
  source: Party & Snapshot & { released?: boolean },
  peers: (Party & Snapshot & { released: boolean })[],
  hotspots: string[],
  change: ReturnType<typeof claimChange> | 'landed' | 'ended_without_landing',
) {
  if (!change) return;
  const release = typeof change === 'string';
  const subjects = release ? union(source) : change;
  const names = new Map<string, string>();
  if (subjects.componentIds.length) {
    // A plan can name more components than a single PostgreSQL parameter list can hold.
    const rows = await tx
      .select({ id: schema.planNodes.id, title: schema.planNodes.title })
      .from(schema.planNodes)
      .where(
        and(
          eq(schema.planNodes.repositoryId, repositoryId),
          sql`${schema.planNodes.id} in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(subjects.componentIds)}::jsonb))`,
        ),
      );
    for (const row of rows) names.set(row.id, row.title);
  }
  const data = boundFactSubjects(subjects, names);
  if (!release && change.kind === 'grown' && !data.paths.length && !data.componentIds.length)
    return;
  // An unresolved edge can outlive a cancelled park. Only the live peer query
  // can supply the receiving task and tenure, even when its scope has moved.
  const waiterPaths = new Map<string, string[]>();
  if (release) {
    const edge = schema.taskClaimDependencies;
    const waiters = await tx
      .select({ taskId: edge.waiterTaskId, paths: edge.overlapFiles })
      .from(edge)
      .where(
        and(
          eq(edge.repositoryId, repositoryId),
          eq(edge.holderTaskId, source.taskId),
          eq(edge.holderClaimedAt, source.claimedAt),
          eq(edge.state, 'unresolved'),
        ),
      );
    for (const waiter of waiters) {
      const paths = waiterPaths.get(waiter.taskId) ?? [];
      paths.push(...waiter.paths);
      waiterPaths.set(waiter.taskId, paths);
    }
  }
  const matched: (Address & { released: boolean })[] = [];
  for (const peer of peers) {
    if (peer.taskId === source.taskId) continue;
    const match = matchFact(subjects, peer, hotspots, names);
    const paths = waiterPaths.get(peer.taskId);
    if (paths) match.paths = normalizeClaimPaths([...match.paths, ...paths]);
    if (paths || match.paths.length || match.componentIds.length)
      matched.push({ ...peer, ...match });
  }
  // A released peer still has a made row that the live source can receive.
  const addresses = matched.filter((peer) => !peer.released);
  await publish(
    tx,
    repositoryId,
    { ...source, matchesIncomplete: subjects.matchesIncomplete },
    release ? change : change.kind,
    data,
    names,
    addresses,
  );
  if (!release && !source.released)
    await linkEarlierClaims(tx, repositoryId, source, matched, names);
}
