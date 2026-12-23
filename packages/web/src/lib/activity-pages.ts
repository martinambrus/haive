import type { TaskEvent } from './api-client';

/** `createdAt` is the writing transaction's start, so a row can commit after newer ones. */
export const EVENT_RECHECK_MS = 60_000;
/** The api refuses a longer `have`. */
export const MAX_HAVE_IDS = 150;

export type ActivityEvent = TaskEvent & { orderKey: string };

export interface EventPage {
  events: ActivityEvent[];
  hasMore: boolean;
}

export type EventRequest = 'first' | 'refresh' | 'older';

/** Compared by identity: returning to a task is a new visit with the same id. */
export interface TaskVisit {
  readonly id: string;
}

export interface ActivityPages {
  visit: TaskVisit;
  events: ActivityEvent[];
  hasOlder: boolean;
}

export function emptyActivityPages(visit: TaskVisit): ActivityPages {
  return { visit, events: [], hasOlder: false };
}

/** Null while this visit's first load is in flight: a second newest page could leave a gap. */
export function nextEventRequest(
  { visit, events }: ActivityPages,
  firstLoads: ReadonlySet<TaskVisit>,
): 'first' | 'refresh' | null {
  if (events.length > 0) return 'refresh';
  return firstLoads.has(visit) ? null : 'first';
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function mergeEventPage(
  state: ActivityPages,
  visit: TaskVisit,
  kind: EventRequest,
  page: EventPage,
): ActivityPages {
  if (state.visit !== visit) return state;
  // A second first-load reply must not reset what "Load older" has since established.
  const setsOlder = kind === 'older' || (kind === 'first' && state.events.length === 0);
  const hasOlder = setsOlder ? page.hasMore : state.hasOlder;
  const byId = new Map(state.events.map((event) => [event.id, event]));
  const added = page.events.filter((event) => !byId.has(event.id));
  if (added.length === 0 && hasOlder === state.hasOlder) return state;
  for (const event of added) byId.set(event.id, event);
  const events = [...byId.values()].sort(
    (a, b) => compare(a.orderKey, b.orderKey) || compare(a.id, b.id),
  );
  return { visit, events, hasOlder };
}

export function refreshQuery({ events, hasOlder }: ActivityPages): URLSearchParams {
  const newest = events.at(-1);
  if (!newest) return new URLSearchParams();
  const floor = Date.parse(newest.createdAt) - EVENT_RECHECK_MS;
  const recent = events.filter((event) => Date.parse(event.createdAt) >= floor);
  const sent = recent.slice(-MAX_HAVE_IDS);
  // Without the tuple floor a refresh would fetch rows that belong to "Load older".
  const tuple = recent.length > MAX_HAVE_IDS || (hasOlder && recent.length === events.length);
  const query = new URLSearchParams(
    tuple
      ? { afterAt: sent[0]!.orderKey, afterId: sent[0]!.id }
      : { afterAt: new Date(floor).toISOString().slice(0, -1) },
  );
  query.set('have', sent.map((event) => event.id).join(','));
  return query;
}

export function olderQuery({ events }: ActivityPages): URLSearchParams {
  const oldest = events[0];
  return new URLSearchParams(oldest ? { beforeAt: oldest.orderKey, beforeId: oldest.id } : {});
}
