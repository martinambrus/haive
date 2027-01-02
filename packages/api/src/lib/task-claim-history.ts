import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { claimsEnabled, projectTaskClaimEvent } from '@haive/shared/task-claims';

export const CLAIM_HISTORY_PAGE_SIZE = 15;
const MAX_LINKS = 20;
type Projection = Parameters<typeof projectTaskClaimEvent>;

/** The local token identifies a boundary only within this viewer's history. Keep the
 * timestamp and tie breaker in PostgreSQL so neither can correlate two users' pages. */
export async function readClaimHistory(
  db: Database,
  taskId: string,
  userId: string,
  cursor?: string,
  limit = CLAIM_HISTORY_PAGE_SIZE,
) {
  if (!(await claimsEnabled())) return { items: [], nextCursor: null };
  const e = schema.taskClaimEvents,
    d = schema.taskClaimEventDeliveries;
  const viewer = db
    .select({
      id: schema.tasks.id,
      userId: schema.tasks.userId,
      repositoryId: schema.tasks.repositoryId,
    })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.userId, userId)))
    .as('viewer_task');
  const own = eq(e.sourceTaskId, viewer.id);
  const common = sql`${schema.tasks.userId}=${e.sourceUserId} and ${viewer.userId}=${e.sourceUserId} and (${own} or ${d.sameOwnerAtSend})`;
  const visible = sql`(select id from task_claim_events where source_task_id=${taskId}::uuid
   union all select event_id from task_claim_event_deliveries where receiver_task_id=${taskId}::uuid)`;
  const token = sql<string>`encode(sha256(convert_to(${taskId}::text || ${userId}::text || ${e.id}::text,'UTF8')), 'hex')`;
  const before = cursor
    ? sql`(${e.createdAt},${e.id}) < (
   select created_at,id from task_claim_events where id in ${visible} and ${token}=${cursor})`
    : undefined;

  // Resolve both current owners in the same statement. Never fetch a foreign title,
  // summary or the source's full list of subjects into the API process.
  const rows = await db
    .select({
      cursor: token,
      event: {
        id: e.id,
        repositoryId: e.repositoryId,
        sourceTaskId: e.sourceTaskId,
        sourceUserId: e.sourceUserId,
        kind: e.kind,
        announceKind: e.announceKind,
        summaryScrubbedAt: e.summaryScrubbedAt,
        summary: sql<
          string | null
        >`case when ${common} and ${e.summaryScrubbedAt} is null then ${e.summary} end`,
        data: sql<NonNullable<Projection[0]['data']>>`case when ${own} then ${e.data}
      else jsonb_build_object('matchesIncomplete',${e.data}->'matchesIncomplete') end`,
      },
      source: {
        id: schema.tasks.id,
        userId: schema.tasks.userId,
        repositoryId: schema.tasks.repositoryId,
        title: sql<string | null>`case when ${common} then ${schema.tasks.title} end`,
        recipients: sql<Projection[2]['recipients']>`case when ${own} and ${common} then (
       select jsonb_agg(links) from (
         select t.id,t.title,t.user_id as "userId",t.repository_id as "repositoryId",r.same_owner_at_send as "sameOwnerAtSend"
         from task_claim_event_deliveries r join tasks t on t.id=r.receiver_task_id
         where r.event_id=${e.id} and r.same_owner_at_send and t.user_id=${e.sourceUserId} and t.repository_id=${e.repositoryId}
         order by t.id limit ${MAX_LINKS}
       ) links) end`,
      },
      viewer: { id: viewer.id, userId: viewer.userId, repositoryId: viewer.repositoryId },
      delivery: {
        eventId: d.eventId,
        receiverTaskId: d.receiverTaskId,
        matchedPaths: d.matchedPaths,
        componentNames: d.componentNames,
        sameOwnerAtSend: d.sameOwnerAtSend,
      },
    })
    .from(e)
    .innerJoin(viewer, eq(viewer.repositoryId, e.repositoryId))
    .innerJoin(
      schema.tasks,
      and(eq(schema.tasks.id, e.sourceTaskId), eq(schema.tasks.repositoryId, e.repositoryId)),
    )
    .leftJoin(d, and(eq(d.eventId, e.id), eq(d.receiverTaskId, viewer.id)))
    .where(
      and(
        inArray(e.id, visible),
        before,
        sql`(not (${own}) or ${e.sourceUserId}=${viewer.userId})`,
      ),
    )
    .orderBy(desc(e.createdAt), desc(e.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit).flatMap((row) => {
    const view = projectTaskClaimEvent(row.event, row.delivery, row.source, row.viewer);
    return view ? [view] : [];
  });
  return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.cursor : null };
}
