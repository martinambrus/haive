import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';

const hidden = new Set(HIDDEN_ACTIVITY_EVENT_TYPES);

export function activityEvents<T extends { eventType: string }>(events: readonly T[]): T[] {
  return events.filter((event) => !hidden.has(event.eventType));
}

const ACTIVITY_EVENT_LABELS: Readonly<Record<string, string>> = {
  'task.budget_parked': 'Task budget reached',
  'task.budget_resumed': 'Task budget resumed',
  'task.budget_unreadable': 'Waiting: the task budget could not be evaluated',
};

/** Display copy only; the event type remains the structural identity. */
export function activityEventLabel(eventType: string): string {
  return Object.hasOwn(ACTIVITY_EVENT_LABELS, eventType)
    ? ACTIVITY_EVENT_LABELS[eventType]!
    : eventType;
}
