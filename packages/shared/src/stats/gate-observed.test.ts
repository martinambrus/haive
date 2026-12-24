import { describe, expect, it } from 'vitest';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from '../constants/activity-events.js';
import { GATE_OBSERVED_EVENT } from '../constants/gate-signals.js';
import { GATE_OBSERVED_LATEST_LIMIT, summarizeGateObserved } from './gate-observed.js';

const payload = (names: string[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  stepId: '09-gate-2-verify-approval',
  round: 0,
  signals: names.map((signal) => ({ signal })),
  ...extra,
});
const at = (day: number) => new Date(Date.UTC(2026, 10, day));
const row = (taskId: string, day: number, value: unknown) => ({
  taskId,
  title: `title ${taskId}`,
  createdAt: at(day),
  payload: value,
});

describe('summarizeGateObserved', () => {
  it('gives a zero row per signal for no events', () => {
    expect(summarizeGateObserved([])).toEqual({
      decisions: 0,
      skipped: 0,
      signals: [
        { signal: 'checkTamper', decisions: 0, tasks: 0 },
        { signal: 'staleCheck', decisions: 0, tasks: 0 },
      ],
      latest: [],
    });
  });

  it('counts approvals and distinct tasks per signal', () => {
    const summary = summarizeGateObserved([
      row('a', 1, payload(['staleCheck'])),
      row('a', 2, payload(['staleCheck', 'checkTamper'])),
      row('b', 3, payload(['staleCheck'])),
    ]);
    expect(summary).toMatchObject({ decisions: 3, skipped: 0 });
    expect(summary.signals).toEqual([
      { signal: 'checkTamper', decisions: 1, tasks: 1 },
      { signal: 'staleCheck', decisions: 3, tasks: 2 },
    ]);
  });

  it('counts a signal repeated within one payload once', () => {
    const summary = summarizeGateObserved([row('a', 1, payload(['staleCheck', 'staleCheck']))]);
    expect(summary.signals[1]).toEqual({ signal: 'staleCheck', decisions: 1, tasks: 1 });
    expect(summary.latest[0]!.signals).toEqual(['staleCheck']);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'staleCheck'],
    ['version 2', payload(['staleCheck'], { version: 2 })],
    ['no stepId', payload(['staleCheck'], { stepId: undefined })],
    ['a non-integer round', payload(['staleCheck'], { round: 1.5 })],
    ['missing signals', payload([], { signals: undefined })],
    ['signals that are not a list', payload([], { signals: { signal: 'staleCheck' } })],
    ['empty signals', payload([])],
    ['an unknown signal', payload(['staleCheck', 'somethingElse'])],
    ['an inherited key as signal', payload(['toString'])],
    ['a non-object entry', payload([], { signals: ['staleCheck'] })],
    ['a null entry', payload([], { signals: [null] })],
  ])('skips %s', (_name, value) => {
    const summary = summarizeGateObserved([row('a', 1, value)]);
    expect(summary).toMatchObject({ decisions: 0, skipped: 1, latest: [] });
    expect(summary.signals.every((s) => s.decisions === 0 && s.tasks === 0)).toBe(true);
  });

  it('lists the newest first from unordered input, without paths or checks, up to the limit', () => {
    const detailed = payload([], {
      signals: [{ signal: 'checkTamper', paths: ['a.ts'], checks: ['tests'], omitted: 1 }],
    });
    const summary = summarizeGateObserved(
      [
        row('a', 2, payload(['staleCheck'])),
        row('c', 9, detailed),
        row('b', 5, payload(['staleCheck', 'checkTamper'])),
      ],
      2,
    );
    expect(summary.decisions).toBe(3);
    expect(summary.latest).toEqual([
      { taskId: 'c', title: 'title c', createdAt: at(9).toISOString(), signals: ['checkTamper'] },
      {
        taskId: 'b',
        title: 'title b',
        createdAt: at(5).toISOString(),
        signals: ['checkTamper', 'staleCheck'],
      },
    ]);
  });

  it('lists ten by default', () => {
    expect(GATE_OBSERVED_LATEST_LIMIT).toBe(10);
    const rows = Array.from({ length: 12 }, (_, i) => row('a', i + 1, payload(['staleCheck'])));
    expect(summarizeGateObserved(rows).latest).toHaveLength(10);
  });

  it('keeps the event out of the activity feed', () => {
    expect(HIDDEN_ACTIVITY_EVENT_TYPES).toContain(GATE_OBSERVED_EVENT);
  });
});
