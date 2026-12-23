import { describe, expect, it } from 'vitest';
import {
  emptyActivityPages,
  mergeEventPage,
  nextEventRequest,
  olderQuery,
  refreshQuery,
  type ActivityEvent,
  type ActivityPages,
} from './activity-pages';

const event = (id: string, second: number, micros = '000'): ActivityEvent => {
  const iso = new Date(Date.UTC(2026, 9, 14, 10, 0, second)).toISOString();
  return {
    id,
    taskId: 't',
    taskStepId: null,
    eventType: 'task.started',
    payload: null,
    createdAt: iso,
    orderKey: `${iso.slice(0, -1)}${micros}`,
  };
};
const visit = { id: 't' };
const ids = (state: ActivityPages) => state.events.map((e) => e.id);
const loaded = (events: ActivityEvent[], hasMore: boolean) =>
  mergeEventPage(emptyActivityPages(visit), visit, 'first', { events, hasMore });

describe('activity pages', () => {
  const first = loaded([event('c', 100), event('d', 200)], true);
  const fresh = { events: [event('e', 201)], hasMore: false };
  const older = { events: [event('a', 1), event('b', 100)], hasMore: false };

  it('holds the first page and asks for it without a cursor', () => {
    expect(refreshQuery(emptyActivityPages(visit)).toString()).toBe('');
    expect(ids(first)).toEqual(['c', 'd']);
    expect(first.hasOlder).toBe(true);
  });

  it('starts no second first load for a visit while one is in flight', () => {
    const empty = emptyActivityPages(visit);
    expect(nextEventRequest(empty, new Set([visit]))).toBeNull();
    expect(nextEventRequest(empty, new Set([{ id: 't' }]))).toBe('first');
    // A failed load leaves the set, so the next poll retries it.
    expect(nextEventRequest(empty, new Set())).toBe('first');
    expect(nextEventRequest(first, new Set([visit]))).toBe('refresh');
  });

  it('places a late row by orderKey then id, never twice', () => {
    const page = { events: [event('z', 150), event('y', 100, '001'), event('d', 200)] };
    const next = mergeEventPage(first, visit, 'refresh', { ...page, hasMore: false });
    expect(ids(next)).toEqual(['c', 'y', 'z', 'd']);
    expect(next.hasOlder).toBe(true);
  });

  it('gives the same list whichever of refresh and load-older arrives first', () => {
    const a = mergeEventPage(mergeEventPage(first, visit, 'refresh', fresh), visit, 'older', older);
    const b = mergeEventPage(mergeEventPage(first, visit, 'older', older), visit, 'refresh', fresh);
    expect(ids(a)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(b).toEqual(a);
    expect(a.hasOlder).toBe(false);
  });

  it('returns the same state for a response that adds nothing', () => {
    expect(mergeEventPage(first, visit, 'refresh', { events: [], hasMore: false })).toBe(first);
  });

  it('keeps what load-older established when a second first load arrives late', () => {
    const paged = mergeEventPage(first, visit, 'older', older);
    const late = mergeEventPage(paged, visit, 'first', { events: first.events, hasMore: true });
    expect(late).toBe(paged);
  });

  it('drops a response for another task', () => {
    const other = emptyActivityPages({ id: 'u' });
    expect(mergeEventPage(other, visit, 'refresh', fresh)).toBe(other);
  });

  it.each([
    ['older', older],
    ['refresh', fresh],
  ] as const)('drops a late %s reply from before A -> B -> A', (kind, page) => {
    const back = { id: 't' };
    const empty = emptyActivityPages(back);
    expect(mergeEventPage(empty, visit, kind, page)).toBe(empty);
    const reloaded = mergeEventPage(empty, back, 'first', {
      events: [event('f', 300)],
      hasMore: true,
    });
    expect(mergeEventPage(reloaded, visit, kind, page)).toBe(reloaded);
  });

  it('asks for older rows before the oldest held one', () => {
    expect(Object.fromEntries(olderQuery(first))).toEqual({
      beforeAt: first.events[0]!.orderKey,
      beforeId: 'c',
    });
  });

  it('rechecks the last minute by time and names what it holds there', () => {
    expect(Object.fromEntries(refreshQuery(first))).toEqual({
      afterAt: '2026-10-14T10:02:20.000',
      have: 'd',
    });
  });

  it('floors on the oldest held row when the window reaches it and older rows exist', () => {
    const state = loaded([event('a', 10), event('b', 20)], true);
    expect(Object.fromEntries(refreshQuery(state))).toEqual({
      afterAt: state.events[0]!.orderKey,
      afterId: 'a',
      have: 'a,b',
    });
  });

  it('floors by time when the window reaches the oldest held row and nothing older exists', () => {
    const query = refreshQuery(loaded([event('a', 10), event('b', 20)], false));
    expect(Object.fromEntries(query)).toEqual({
      afterAt: '2026-10-14T09:59:20.000',
      have: 'a,b',
    });
  });

  it('floors on the oldest id it can send when the window holds more than 150', () => {
    const many = Array.from({ length: 151 }, (_, n) => event(`id-${1000 + n}`, 10));
    const query = refreshQuery(loaded(many, false));
    expect(query.get('afterId')).toBe('id-1001');
    expect(query.get('have')!.split(',')).toHaveLength(150);
  });
});
