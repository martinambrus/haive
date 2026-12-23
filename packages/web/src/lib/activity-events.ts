import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';

const hidden = new Set(HIDDEN_ACTIVITY_EVENT_TYPES);

export function activityEvents<T extends { eventType: string }>(events: readonly T[]): T[] {
  return events.filter((event) => !hidden.has(event.eventType));
}
