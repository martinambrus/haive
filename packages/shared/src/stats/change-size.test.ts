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
  const result: DeliveryEvent = {
    id,
    taskId: id,
    eventType: 'change_size.delivered',
    createdAt: new Date('2027-01-11T00:00:00Z'),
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
  const value = result.payload as DeliveredSize;
  if (value.measurement.result) {
    if (extra.approximate) {
      value.measurement.result.files[0]!.size!.approximate = true;
      value.measurement.result.total.approximate = true;
    }
    if (extra.partial) {
      value.measurement.result.files[0]!.size = null;
      value.measurement.result.total.nullFiles = 1;
    }
  }
  return result;
}
const build = (events: DeliveryEvent[], options = opts) =>
  buildDeliveredChangeSizes(events, options);
const row = (events: DeliveryEvent[]) => build(events).panels[0]!.rows[0]!;

it('counts malformed numeric records across history independently of task scope', () => {
  const bad = event('old', 2, { acceptedAt: '2027-02-01T00:00:00Z' });
  (bad.payload as DeliveredSize).measurement.result!.files[0]!.size!.net = 999;
  const report = buildDeliveredChangeSizes([bad, bad], { ...opts, cliProviderId: 'absent' });
  expect(report.excludedRecords.malformed).toBe(1);
  expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(0);
});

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
      event('missing', 2, { partial: true, measurement: { state: 'unknown', reason: 'failed' } }),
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
  it('discloses files outside the measured languages on a delivery where no file was measured', () => {
    const report = build([
      event('config-only', 2, {
        partial: true,
        measurement: {
          state: 'unknown',
          reason: 'No changed file could be measured.',
          files: [
            { path: 'package.json', size: null },
            { path: 'src/a.ts', size: null },
          ],
        },
      }),
    ]);
    expect(report.excluded).toMatchObject({
      missing_measurement: 1,
      outside_measured_languages: 1,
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

function outcomeEvents(
  kind: string,
  id: string,
  extra: Partial<DeliveredSize> = {},
): DeliveryEvent[] {
  const delivery = event(id, 2, extra);
  if (kind === 'not_accepted')
    Object.assign(delivery.payload as object, {
      accepted: false,
      acceptedAt: null,
      outcome: 'declined',
    });
  if (kind === 'ambiguous') return [delivery, { ...delivery, id: id + '-tie' }];
  if (kind === 'invalidated')
    return [
      delivery,
      {
        id: id + '-reset',
        taskId: id,
        eventType: 'change_size.delivery_invalidated',
        payload: {
          ...unknownDelivery(
            { taskId: id, taskStepId: 'step', generation: 0, round: 0 },
            'invalidated',
          ),
          terminal: true,
          invalidatedEventIds: [id],
        },
      },
    ];
  if (kind === 'reverted')
    return [
      delivery,
      {
        id: id + '-revert',
        taskId: id,
        eventType: 'change_size.delivery_reverted',
        payload: { version: 1, deliveryEventId: id },
      },
    ];
  return [delivery];
}

describe('scoped exclusion populations', () => {
  it.each(['ambiguous', 'invalidated', 'reverted', 'not_accepted'])(
    '%s counts only tasks in the window and provider facet',
    (kind) => {
      const inside = outcomeEvents(kind, 'inside');
      const outside = outcomeEvents(kind, 'outside', { acceptedAt: '2027-02-01T00:00:00Z' });
      outside[0]!.createdAt = new Date(toMs);
      const other = outcomeEvents(kind, 'other');
      (other[0]!.payload as DeliveredSize).writers![0]!.providerId = 'other';
      const report = buildDeliveredChangeSizes([...inside, ...outside, ...other], {
        ...opts,
        cliProviderId: 'p',
      });
      expect(report.excluded[kind as keyof typeof report.excluded]).toBe(1);
      expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(1);
      expect(report.panels).toEqual([]);
    },
  );
  it.each([
    ['legacy', { net: 9 }],
    ['malformed', { version: 2 }],
    ['unsupported_version', { version: 99 }],
  ])('counts %s records once separately from tasks', (kind, payload) => {
    const bad = { ...event('bad'), payload };
    const report = build([bad, bad]);
    expect(report).toMatchObject({ excludedRecords: { [kind as string]: 1 } });
    expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(0);
  });
});

it('assigns producer unknown fallbacks to missing_measurement alone', () => {
  const fallback = event('fallback', 2, {
    partial: true,
    counterVersion: null,
    runtimeVersion: null,
    grammarPackageVersion: null,
    writers: null,
    measurement: { state: 'unknown', reason: 'unavailable' },
  });
  const report = build([fallback]);
  expect(report.excluded.missing_measurement).toBe(1);
  expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(1);
});

describe('exclusive measurement exclusion controls', () => {
  const cases: [string, Partial<DeliveredSize>][] = [
    [
      'missing_measurement',
      {
        partial: true,
        counterVersion: null,
        runtimeVersion: null,
        grammarPackageVersion: null,
        measurement: { state: 'unknown', reason: 'failed' },
      },
    ],
    ['unsupported_version', { counterVersion: 9, partial: true, approximate: true, writers: null }],
    ['partial', { partial: true, approximate: true, writers: null }],
    ['approximate', { approximate: true, writers: null }],
    ['missing_author', { writers: null }],
  ];
  it.each(cases)('%s is exclusive, windowed and provider scoped', (reason, extra) => {
    const inside = event('inside', 2, extra);
    const outside = event('outside', 2, { ...extra, acceptedAt: '2027-02-01T00:00:00Z' });
    const other = event('other', 2, extra);
    const value = other.payload as DeliveredSize;
    if (value.writers) value.writers = value.writers.map((w) => ({ ...w, providerId: 'other' }));
    const all = build([inside, outside, other]);
    expect(all.excluded[reason as keyof typeof all.excluded]).toBe(2);
    expect(Object.values(all.excluded).reduce((a, b) => a + b, 0)).toBe(2);
    const filtered = buildDeliveredChangeSizes([inside, outside, other], {
      ...opts,
      cliProviderId: 'p',
    });
    const expected = extra.writers === null ? 0 : 1;
    expect(filtered.excluded[reason as keyof typeof filtered.excluded]).toBe(expected);
    expect(Object.values(filtered.excluded).reduce((a, b) => a + b, 0)).toBe(expected);
    expect(all.panels).toEqual([]);
  });
  it.each([
    ['legacy', { net: 9 }],
    ['malformed', { version: 2 }],
    ['unsupported_version', { version: 99 }],
  ])(
    '%s record diagnostics retain history under window and provider filters',
    (reason, payload) => {
      const records = [
        event('inside'),
        event('outside', 2, { acceptedAt: '2027-02-01T00:00:00Z' }),
      ].map((e) => ({ ...e, payload }));
      records[1]!.createdAt = new Date(toMs);
      const report = buildDeliveredChangeSizes([...records, records[0]!], {
        ...opts,
        cliProviderId: 'absent',
      });
      expect(report).toMatchObject({ excludedRecords: { [reason as string]: 2 } });
      expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(0);
    },
  );
});

it('counts complete deliveries without implementation languages exactly once in scope', () => {
  const noCode = (id: string, acceptedAt = '2027-01-10T00:00:00Z', providerId = 'p') => {
    const e = event(id, 0, { acceptedAt });
    const v = e.payload as DeliveredSize;
    v.measurement.result!.files = [];
    v.writers![0]!.providerId = providerId;
    v.writers![0]!.served = null;
    return e;
  };
  const report = buildDeliveredChangeSizes(
    [
      noCode('inside'),
      noCode('outside', '2027-02-01T00:00:00Z'),
      noCode('other', undefined, 'other'),
    ],
    { ...opts, cliProviderId: 'p' },
  );
  expect(report).toMatchObject({ excluded: { no_implementation_language: 1 } });
  expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(1);
  expect(report.panels).toEqual([]);
});
it('counts invalid numeric evidence once without also counting row attribution', () => {
  const e = event('bad');
  const v = e.payload as DeliveredSize;
  v.writers![0]!.served = null;
  v.measurement.result!.files[0]!.size!.net = 999;
  const report = build([e, e]);
  expect(report.excluded.invalid_measurement).toBe(1);
  expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(1);
  expect(report.excludedRecords.malformed).toBe(1);
});

it.each(['older', 'newer', 'only'])(
  'counts unreadable terminal tasks (%s) once in scope without reviving samples',
  (order) => {
    const group = (id: string, acceptedAt = '2027-01-10T00:00:00Z', providerId = 'p') => {
      const good = event(id, 2, { epoch: 1, acceptedAt });
      (good.payload as DeliveredSize).writers![0]!.providerId = providerId;
      const bad = event(id, 2, { epoch: order === 'older' ? 0 : 2, acceptedAt });
      (bad.payload as DeliveredSize).writers![0]!.providerId = providerId;
      (bad.payload as Record<string, unknown>).measurement = null;
      bad.id += '-broken';
      return order === 'only' ? [bad, bad] : [good, bad, bad];
    };
    const events = [
      ...group('inside'),
      ...group('outside', '2027-02-01T00:00:00Z'),
      ...group('other', undefined, 'other'),
    ];
    const report = buildDeliveredChangeSizes(events, { ...opts, cliProviderId: 'p' });
    expect(report).toMatchObject({
      excluded: { unreadable_terminal: 1 },
      excludedRecords: { malformed: 3 },
    });
    expect(Object.values(report.excluded).reduce((a, b) => a + b, 0)).toBe(1);
    expect(report.panels).toEqual([]);
  },
);

describe('per-language completeness', () => {
  function multilingual(id: string) {
    const e = event(id);
    const v = e.payload as DeliveredSize;
    const result = v.measurement.result!;
    result.files.push({ path: 'b.py', size: { ...result.files[0]!.size! } });
    return { e, v, result };
  }
  it.each(['package.json', 'ci.yml', 'vendor/gitlink'])(
    'samples TypeScript alongside producer-shaped unmeasured %s',
    (path) => {
      const e = event('mixed');
      const v = e.payload as DeliveredSize;
      v.measurement.result!.files.push({ path, size: null });
      v.measurement.result!.total.nullFiles = 1;
      v.partial = true;
      const report = build([e]);
      expect(report.panels).toMatchObject([
        { language: 'typescript', rows: [{ n: 1, medianNet: 2 }] },
      ]);
      expect(report.excluded).toMatchObject({ outside_measured_languages: 1, partial: 0 });
      expect(report.excludedPanels).toEqual([]);
    },
  );
  it('excludes only the language with a null file, without reading producer flags', () => {
    const { e, v, result } = multilingual('partial');
    result.files.push({ path: 'also.ts', size: { ...result.files[0]!.size! } });
    result.files[0]!.size = null;
    result.total.nullFiles = 1;
    v.partial = true;
    for (const partial of [true, false]) {
      v.partial = partial;
      const report = build([e]);
      expect(report.panels).toMatchObject([{ language: 'python', rows: [{ n: 1, medianNet: 2 }] }]);
      expect(report.excluded.partial).toBe(0);
      expect(report.excludedPanels).toMatchObject([
        { language: 'typescript', excluded: { partial: 1 } },
      ]);
    }
  });
  it('excludes only the approximate language from headline samples', () => {
    const { e, v, result } = multilingual('approximate');
    result.files[0]!.size!.approximate = true;
    result.total.approximate = true;
    v.approximate = true;
    const report = build([e]);
    expect(report.panels).toMatchObject([{ language: 'python', rows: [{ n: 1 }] }]);
    expect(report.excluded.approximate).toBe(0);
    expect(report.excludedPanels).toMatchObject([
      { language: 'typescript', excluded: { approximate: 1 } },
    ]);
  });
  it('keeps task-level precedence when no language can provide a sample', () => {
    const { e, v, result } = multilingual('none');
    result.files[0]!.size = null;
    result.files[1]!.size!.approximate = true;
    result.total.nullFiles = 1;
    result.total.approximate = true;
    v.partial = v.approximate = true;
    const report = build([e]);
    expect(report.panels).toEqual([]);
    expect(report.excluded).toMatchObject({ partial: 1, approximate: 0 });
    expect(report.excludedPanels).toMatchObject([
      { language: 'python', excluded: { approximate: 1 } },
      { language: 'typescript', excluded: { partial: 1 } },
    ]);
  });
  it('counts outside-language tasks once, in the same window and provider scope as samples', () => {
    const outside = (id: string, acceptedAt?: string, providerId = 'p') => {
      const e = event(id, 2, acceptedAt ? { acceptedAt } : {});
      const v = e.payload as DeliveredSize;
      v.measurement.result!.files.push(
        { path: 'package.json', size: null },
        { path: 'ci.yml', size: null },
      );
      v.measurement.result!.total.nullFiles = 2;
      v.partial = true;
      v.writers![0]!.providerId = providerId;
      return e;
    };
    const inside = outside('inside');
    const report = buildDeliveredChangeSizes(
      [
        inside,
        inside,
        outside('end', '2027-02-01T00:00:00Z'),
        outside('other', undefined, 'other'),
      ],
      { ...opts, cliProviderId: 'p' },
    );
    expect(report.excluded).toMatchObject({ outside_measured_languages: 1, partial: 0 });
    expect(report.panels[0]!.rows[0]!.n).toBe(1);
  });
});

it('retains task-level rejection of invalid numeric evidence across languages', () => {
  const e = event('invalid-multilingual');
  const result = (e.payload as DeliveredSize).measurement.result!;
  result.files.push({ path: 'b.py', size: { ...result.files[0]!.size! } });
  result.files[0]!.size!.net = 999;
  const report = build([e]);
  expect(report.panels).toEqual([]);
  expect(report.excluded.invalid_measurement).toBe(1);
});
