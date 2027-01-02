import { describe, expect, it } from 'vitest';
import { unknownDelivery, type DeliveredSize } from '../delivered-size.js';
import { buildDeliveredChangeSizes, type DeliveryEvent } from './change-size.js';

const fromMs = Date.parse('2027-01-01Z');
const toMs = Date.parse('2027-02-01Z');
const opts = { fromMs, toMs };
function event(id: string, net = 2, extra: Partial<DeliveredSize> = {}): DeliveryEvent {
  const added = Math.max(0, net),
    deleted = Math.max(0, -net);
  const size = {
    added,
    deleted,
    net,
    churn: added + deleted,
    structuralChurn: 0,
    approximate: false,
  };
  return {
    id,
    taskId: id,
    eventType: 'change_size.delivered',
    payload: {
      ...unknownDelivery({ taskId: id, taskStepId: 'step', generation: 0, round: 0 }),
      terminal: true,
      accepted: true,
      outcome: 'committed',
      acceptedAt: '2027-01-10T00:00:00Z',
      headCommit: 'a'.repeat(40),
      counterVersion: 1,
      runtimeVersion: '0.27.3',
      grammarPackageVersion: '0.3.1',
      partial: false,
      measurement: {
        state: 'measured',
        result: {
          version: 1,
          touched: ['a.ts'],
          excluded: [],
          files: [{ path: 'a.ts', size }],
          total: { ...size, nullFiles: 0 },
        },
      },
      writers: [
        {
          invocationId: 'i',
          taskStepId: 's',
          stepId: '07',
          generation: 0,
          round: 0,
          issueId: null,
          role: 'implementation',
          providerId: 'p',
          cliName: 'codex',
          served: 'model',
          identitySource: 'reported',
          identityMatch: 'exact',
        },
      ],
      outerFixRounds: 0,
      ...extra,
    },
  };
}
const build = (events: DeliveryEvent[], options = opts) =>
  buildDeliveredChangeSizes(events, options);
const row = (events: DeliveryEvent[]) => build(events).panels[0]!.rows[0]!;

describe('delivered task-language observations', () => {
  it('uses odd and even medians with outliers, signed and valid zero nets', () => {
    expect(row([-4, 0, 2, 8, 999].map((n, i) => event(String(i), n)))).toMatchObject({
      medianNet: 2,
      medianChurn: 4,
      n: 5,
      lowSample: false,
    });
    expect(row([-4, 0, 8, 999].map((n, i) => event(String(i), n)))).toMatchObject({
      medianNet: 4,
      medianChurn: 6,
      lowSample: true,
    });
    expect(row([event('zero', 0)])).toMatchObject({ medianNet: 0, medianChurn: 0, n: 1 });
  });
  it('selects one latest terminal outcome before the window, independent of input order', () => {
    const old = event('t');
    const newer = { ...event('t', 9, { epoch: 1 }), id: 'new' };
    expect(row([newer, old]).medianNet).toBe(9);
    for (const extra of [
      { accepted: false, outcome: 'unknown' as const },
      { acceptedAt: '2027-02-01T00:00:00Z' },
    ]) {
      expect(build([old, { ...event('t', 9, { epoch: 1, ...extra }), id: 'new' }]).panels).toEqual(
        [],
      );
    }
  });
  it('uses explicit invalidated ids despite reversed transaction clocks; fresh recovery survives', () => {
    const old = event('t');
    const tomb = {
      id: 'reset',
      taskId: 't',
      eventType: 'change_size.delivery_invalidated',
      payload: {
        ...unknownDelivery(
          { taskId: 't', taskStepId: 'step', generation: 0, round: 0 },
          'invalidated',
        ),
        terminal: true,
        invalidatedEventIds: ['t'],
      },
    };
    expect(build([old, tomb]).panels).toEqual([]);
    expect(row([old, tomb, { ...event('t', 8, { epoch: 1 }), id: 'fresh' }]).medianNet).toBe(8);
    const legacy = { ...tomb, payload: { ...tomb.payload, invalidatedEventIds: undefined } };
    expect(build([old, legacy]).panels).toEqual([]);
  });
  it('accepts clean DAG delivery and excludes a recorded revert contract', () => {
    expect(row([event('t', 3, { outcome: 'accepted_clean_tree' })]).n).toBe(1);
    expect(
      build([
        event('t'),
        {
          id: 'r',
          taskId: 't',
          eventType: 'change_size.delivery_reverted',
          payload: { version: 1, deliveryEventId: 't' },
        },
      ]).panels,
    ).toEqual([]);
  });
  it('never counts malformed or legacy payloads', () => {
    for (const payload of [
      null,
      [],
      'oops',
      { net: 9 },
      { version: 2 },
      { ...(event('t').payload as object), taskId: 'wrong' },
    ]) {
      expect(
        build([{ id: 't', taskId: 't', eventType: 'change_size.delivered', payload }]).panels,
      ).toEqual([]);
    }
  });
  it('reports distinct missing and excluded populations without numeric samples', () => {
    const report = build([
      event('partial', 2, { partial: true }),
      event('approx', 2, { approximate: true }),
      event('version', 2, { counterVersion: 9 }),
      event('author', 2, { writers: null }),
      event('missing', 2, { measurement: { state: 'unknown', reason: 'failed' } }),
    ]);
    expect(report.excluded).toMatchObject({
      partial: 1,
      approximate: 1,
      unsupported_version: 1,
      missing_author: 1,
      missing_measurement: 1,
    });
    expect(report.panels).toEqual([]);
  });
  it('partitions language and all versions; multilingual tasks count once per panel', () => {
    const a = event('a');
    const payload = a.payload as DeliveredSize;
    payload.measurement.result!.files.push({
      ...payload.measurement.result!.files[0]!,
      path: 'b.py',
    });
    expect(build([a]).panels.map((p) => [p.language, p.rows[0]!.n])).toEqual([
      ['python', 1],
      ['typescript', 1],
    ]);
    expect(
      build([
        event('a'),
        event('b', 2, { runtimeVersion: 'other' }),
        event('c', 2, { grammarPackageVersion: 'other' }),
      ]).panels,
    ).toHaveLength(3);
  });
  it('classifies full authors before provider facet; separates not_recorded and unclassified', () => {
    const mixed = event('mixed');
    const p = mixed.payload as DeliveredSize;
    p.writers!.push({ ...p.writers![0]!, providerId: 'other', served: 'other' });
    expect(
      buildDeliveredChangeSizes([mixed], { ...opts, cliProviderId: 'p' }).panels[0]!.rows[0]!
        .attribution,
    ).toBe('mixed');
    const nr = event('nr');
    (nr.payload as DeliveredSize).writers![0]!.served = null;
    const uc = event('uc');
    (uc.payload as DeliveredSize).writers![0]!.role = 'unclassified';
    expect(build([nr, uc]).excluded).toMatchObject({ not_recorded: 1, unclassified: 1 });
    expect(
      build([nr, uc])
        .panels[0]!.rows.map((r) => r.attribution)
        .sort(),
    ).toEqual(['not_recorded', 'unclassified']);
  });
  it('attaches excluded populations to the matching panel without creating zero samples', () => {
    const report = build([event('valid'), event('partial', 2, { partial: true })]);
    expect(report.panels[0]!.excluded).toEqual({ partial: 1 });
    expect(report.panels[0]!.rows[0]!.n).toBe(1);
    expect(report.excludedPanels[0]!.excluded).toEqual({ partial: 1 });
  });
  it('suppresses ambiguous terminal attempts and unreadable later evidence', () => {
    expect(build([event('t'), { ...event('t', 9), id: 'tie' }]).panels).toEqual([]);
    const broken = event('t', 9, { epoch: 1 });
    (broken.payload as Record<string, unknown>).measurement = null;
    broken.id = 'broken';
    expect(build([event('t'), broken]).panels).toEqual([]);
  });
  it('uses snapshot fix rounds with an independent sample size; unknown stays null', () => {
    expect(
      row([
        event('a', 2, { outerFixRounds: 1 }),
        event('b', 2, { outerFixRounds: null }),
        event('c', 2, { outerFixRounds: 5 }),
      ]),
    ).toMatchObject({ medianFixRounds: 3, fixRoundsN: 2 });
    expect(row([event('a', 2, { outerFixRounds: null })])).toMatchObject({
      medianFixRounds: null,
      fixRoundsN: 0,
    });
  });
});
