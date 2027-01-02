import { canonicalUuid, schema } from '@haive/database';
import {
  CLAIM_COMPONENT_ID,
  MAX_TASK_CLAIM_FILES,
  normalizeClaimPaths,
  type TaskClaimView,
} from './task-claim-paths.js';
import { isListableName } from './utils/fenced-agent-text.js';

type Event = typeof schema.taskClaimEvents.$inferSelect;
type Delivery = typeof schema.taskClaimEventDeliveries.$inferSelect;
type CurrentTask = { id: string; repositoryId: string | null; userId: string | null };

export interface TaskClaimEventView {
  kind: Exclude<Event['kind'], 'announce'> | NonNullable<Event['announceKind']>;
  paths: string[];
  components: string[];
  matchesIncomplete: boolean;
  task?: TaskClaimView['task'];
  summary?: string;
  summaryScrubbed?: true;
}

/** The caller supplies the current source and authenticated viewer from one snapshot.
 * Only the addressed subset belongs on the receiver's page or in its prompt.
 * The prompt renderer must still fence every value because even a listable name is untrusted. */
export function projectTaskClaimEvent(
  event: Pick<
    Event,
    | 'id'
    | 'repositoryId'
    | 'sourceTaskId'
    | 'sourceUserId'
    | 'kind'
    | 'announceKind'
    | 'summaryScrubbedAt'
  > &
    Partial<Pick<Event, 'summary'>>,
  delivery: Pick<
    Delivery,
    'eventId' | 'receiverTaskId' | 'matchedPaths' | 'componentNames' | 'sameOwnerAtSend'
  >,
  source: CurrentTask & { title?: string | null },
  viewer: CurrentTask,
  maxPerList = MAX_TASK_CLAIM_FILES,
): TaskClaimEventView | null {
  if (
    delivery.eventId !== event.id ||
    delivery.receiverTaskId !== viewer.id ||
    event.sourceTaskId !== source.id ||
    !event.repositoryId ||
    event.repositoryId !== source.repositoryId ||
    event.repositoryId !== viewer.repositoryId
  )
    return null;

  let kind: TaskClaimEventView['kind'];
  if (event.kind === 'announce') {
    if (
      !event.announceKind ||
      !schema.taskClaimEvents.announceKind.enumValues.includes(event.announceKind)
    )
      return null;
    kind = event.announceKind;
  } else {
    if (!schema.taskClaimEvents.kind.enumValues.includes(event.kind)) return null;
    kind = event.kind;
  }

  // JSON arrays can contain objects even when the column's TypeScript type says string[].
  const listable = (name: unknown): name is string =>
    typeof name === 'string' && isListableName(name);
  const matchedPaths = new Set(delivery.matchedPaths);
  const componentNames = new Set(delivery.componentNames);
  // A normalized spelling can refer to a different file. Only show exact matches from the delivery.
  const paths = normalizeClaimPaths([...matchedPaths].filter(listable))
    .filter((path) => matchedPaths.has(path))
    .slice(0, maxPerList);
  const components = [...componentNames]
    .filter(listable)
    .filter((name) => !CLAIM_COMPONENT_ID.test(canonicalUuid(name.trim())))
    .sort()
    .slice(0, maxPerList);
  const view: TaskClaimEventView = {
    kind,
    paths,
    components,
    // Compare distinct matches so filtering and truncation count, but duplicates do not.
    matchesIncomplete: paths.length < matchedPaths.size || components.length < componentNames.size,
  };

  // Equality today alone would reveal the previous owner's text after a joint transfer.
  if (
    delivery.sameOwnerAtSend === true &&
    event.sourceUserId &&
    source.userId === event.sourceUserId &&
    viewer.userId === event.sourceUserId
  ) {
    if (typeof source.title === 'string') view.task = { id: source.id, title: source.title };
    if (event.kind === 'announce') {
      if (event.summaryScrubbedAt === null) {
        if (typeof event.summary === 'string') view.summary = event.summary;
      } else view.summaryScrubbed = true;
    }
  }
  return view;
}
