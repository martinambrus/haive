import { describe, expect, it } from 'vitest';
import { isAwaitingFormInput, submitErrorFor } from './submit-state';

const STAMP = '2026-09-13T11:08:31.100Z';

describe('isAwaitingFormInput', () => {
  it('is true for a form the worker parked', () => {
    expect(isAwaitingFormInput({ status: 'waiting_form', waitingStartedAt: STAMP })).toBe(true);
  });

  it('is false for a form submitted but not yet picked up', () => {
    // The submit route clears the stamp and leaves the status for the worker to move.
    expect(isAwaitingFormInput({ status: 'waiting_form', waitingStartedAt: null })).toBe(false);
  });

  it('is false for a stamped CLI park', () => {
    expect(isAwaitingFormInput({ status: 'waiting_cli', waitingStartedAt: STAMP })).toBe(false);
  });

  it('is false with no step', () => {
    expect(isAwaitingFormInput(null)).toBe(false);
    expect(isAwaitingFormInput(undefined)).toBe(false);
  });
});

describe('submitErrorFor', () => {
  const error = { stepRowId: 'row-a', message: 'The repository is busy, try again' };

  it('shows the message on the step that failed', () => {
    expect(submitErrorFor(error, 'row-a')).toBe('The repository is busy, try again');
  });

  it('shows nothing on another round of the step, or with no error', () => {
    expect(submitErrorFor(error, 'row-b')).toBeNull();
    expect(submitErrorFor(null, 'row-a')).toBeNull();
  });
});
