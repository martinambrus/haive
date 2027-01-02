import { describe, expect, it } from 'vitest';
import { activityEventLabel, activityEvents } from './activity-events';

describe('Activity events', () => {
  it('hides read-only claim observations from the human feed', () => {
    expect(
      activityEvents([{ eventType: 'task.claim_overlap_observed' }, { eventType: 'task.started' }]),
    ).toEqual([{ eventType: 'task.started' }]);
  });
  it('hides reconcile measurements and insight journals while retaining user actions and unknown event types', () => {
    const events = [
      { eventType: 'learning.accepted' },
      { eventType: 'learning.reconciled' },
      { eventType: 'learning.refine' },
      { eventType: 'future.user_action' },
      { eventType: 'insight.batch' },
      { eventType: 'insight.page' },
      { eventType: 'task.markdown_report' },
    ];
    expect(activityEvents(events)).toEqual([events[0], events[2], events[3]]);
    expect(events).toHaveLength(7);
    expect(activityEvents([events[1]!, events[4]!, events[5]!, events[6]!])).toEqual([]);
  });

  it('hides the step-guidance measurements, which carry ids and counts for the tooling page', () => {
    const events = [
      { eventType: 'guidance.injected' },
      { eventType: 'guidance.recurred' },
      { eventType: 'guidance.injection_missed' },
      { eventType: 'guidance.future_user_action' },
    ];
    expect(activityEvents(events)).toEqual([events[3]]);
  });
});

it('keeps attempt measurement events in the API, out of Activity', () => {
  expect(
    activityEvents([
      { eventType: 'fix_loop.attempt' },
      { eventType: 'fix_loop.attempt_scored' },
      { eventType: 'fix_loop.started' },
    ]),
  ).toEqual([{ eventType: 'fix_loop.started' }]);
});

it('hides verification tree measurements while retaining unknown events', () => {
  expect(
    activityEvents([
      { eventType: 'verification.tree' },
      { eventType: 'verification.check_tamper' },
      { eventType: 'verification.gate_observed' },
      { eventType: 'verification.future_action' },
    ]),
  ).toEqual([{ eventType: 'verification.future_action' }]);
});

it('keeps PR merge bookkeeping available only through the events API', () => {
  const events = [
    { eventType: 'task.pr_merged', payload: { version: 1 } },
    { eventType: 'task.pr_merged', payload: { version: 2 } },
    { eventType: 'task.completed', payload: {} },
  ];
  expect(activityEvents(events)).toEqual([events[2]]);
  expect(events).toHaveLength(3);
});

it('keeps change size measurements in the API, out of Activity', () => {
  expect(
    activityEvents([
      { eventType: 'change_size.measured' },
      { eventType: 'change_size.delivered' },
      { eventType: 'task.started' },
    ]),
  ).toEqual([{ eventType: 'task.started' }]);
});

it('hides the host records of a fix pass, as it does the check-tamper observation', () => {
  expect(
    activityEvents([
      { eventType: 'fix_tests.before' },
      { eventType: 'fix_tests.after' },
      { eventType: 'fix_tests.future_action' },
    ]),
  ).toEqual([{ eventType: 'fix_tests.future_action' }]);
});

it('shows budget holds in Activity with readable copy and safe error evidence', () => {
  const event = {
    eventType: 'task.budget_unreadable',
    payload: { error: 'Database operation failed' },
  };
  expect(activityEvents([event])).toEqual([event]);
  expect(activityEventLabel(event.eventType)).toBe(
    'Waiting: the task budget could not be evaluated',
  );
  expect(activityEventLabel('task.budget_parked')).toBe('Task budget reached');
  expect(activityEventLabel('task.budget_resumed')).toBe('Task budget resumed');
  expect(activityEventLabel('future.event')).toBe('future.event');
  expect(activityEventLabel('toString')).toBe('toString');
});

it('keeps task outcomes out of Activity after collection is disabled', () => {
  expect(
    activityEvents([
      { eventType: 'outcome.merged' },
      { eventType: 'outcome.closed_unmerged' },
      { eventType: 'outcome.reverted' },
    ]),
  ).toEqual([]);
});
