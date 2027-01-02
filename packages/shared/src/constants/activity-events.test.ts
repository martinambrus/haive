import { expect, it } from 'vitest';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from './activity-events.js';

it('keeps cleanup Retry defaults out of Activity', () => {
  expect(HIDDEN_ACTIVITY_EVENT_TYPES).toContain('step.cleanup_defaults');
});

it('keeps the consumed repair marker out of Activity', () => {
  expect(HIDDEN_ACTIVITY_EVENT_TYPES).toContain('step.ai_fix_consumed');
  expect(HIDDEN_ACTIVITY_EVENT_TYPES).toContain('invocation.purpose');
});

it('keeps the unavailable optional call marker out of Activity', () => {
  expect(HIDDEN_ACTIVITY_EVENT_TYPES).toContain('step.optional_call_unavailable');
});
