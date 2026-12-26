import { describe, expect, it } from 'vitest';
import {
  decideReviewPages,
  type ReviewRun,
} from '../src/step-engine/steps/onboarding/_stage-paths.js';

/** A first run live from 100 to 200, then a Retry dispatched after it. */
const WINDOW = { from: 100, to: 200 };
const BEFORE = 50;
const IN_RUN = 150;
const AFTER = 300;
const RETRY_WINDOW = { from: 250, to: 400 };
const FAILED = { exitCode: 1, errorMessage: null };
const SUCCEEDED = { exitCode: 0, errorMessage: null };

type Pages = Record<string, string>;

const old: Pages = { legacy: 'L', personal: 'P' };
const stamp = (mtimeMs: number, ctimeMs: number = mtimeMs) => ({ mtimeMs, ctimeMs });

/** What the two dispatches saw and what stands at the commit; unlisted pages are untouched. */
function decide(c: {
  atRetry: Pages;
  current?: Pages;
  times?: Record<string, { mtimeMs: number; ctimeMs: number }>;
  first?: Partial<ReviewRun>;
  retry?: Partial<ReviewRun>;
  add?: string[];
  tracked?: string[];
}) {
  const current = c.current ?? c.atRetry;
  return decideReviewPages({
    runs: [
      { baseline: old, window: WINDOW, ...FAILED, ...c.first },
      { baseline: c.atRetry, window: null, ...SUCCEEDED, ...c.retry },
    ],
    current,
    times: {
      ...Object.fromEntries(Object.keys(current).map((rel) => [rel, stamp(BEFORE)])),
      ...c.times,
    },
    add: new Set(c.add),
    tracked: new Set(c.tracked ?? ['legacy']),
  });
}

const deleted: Pages = { personal: 'P' };
const wrote: Pages = { personal: 'P', 'run-page': 'R' };

describe('decideReviewPages: a page a 09_3 run deleted', () => {
  it.each([
    { case: 'by its exit code', atRetry: deleted },
    {
      case: 'by reporting an error',
      atRetry: deleted,
      first: { ...SUCCEEDED, errorMessage: 'e' },
    },
    { case: 'and also wrote a page', atRetry: wrote, times: { 'run-page': stamp(IN_RUN) } },
    {
      case: 'and also wrote a page the Retry rewrote',
      atRetry: wrote,
      current: { personal: 'P', 'run-page': 'R2' },
      times: { 'run-page': stamp(AFTER) },
      retry: { window: RETRY_WINDOW, ...FAILED },
    },
  ])('is removed when the run failed $case', (c) => {
    expect(decide(c).remove).toEqual(['legacy']);
  });

  it.each([
    { case: 'the person deleted after the retry was sent', atRetry: old, current: deleted },
    { case: 'gone after a run that succeeded', atRetry: deleted, first: SUCCEEDED },
    {
      case: 'gone in a run whose end a restart stamped',
      atRetry: deleted,
      first: { window: null },
    },
  ])('keeps a page $case', (c) => {
    expect(decide(c).remove).toEqual([]);
  });
});

describe('decideReviewPages: a page a 09_3 run moved', () => {
  const moved: Pages = { personal: 'P', renamed: 'L' };

  it.each([
    {
      case: 'renamed outside the run by a failed run',
      atRetry: moved,
      times: { renamed: stamp(BEFORE, AFTER) },
    },
    { case: 'moved onto another by a failed run', atRetry: { personal: 'L' } },
    {
      case: 'moved by a failed run and edited by the person before the Retry',
      atRetry: { personal: 'P', renamed: 'E' },
      times: { renamed: stamp(AFTER) },
    },
    {
      case: 'moved by a failed run and edited by the person after the Retry was sent',
      atRetry: moved,
      current: { personal: 'P', renamed: 'E' },
      times: { renamed: stamp(AFTER) },
    },
    {
      case: 'moved and edited by a failed run, then edited by the person after the Retry was sent',
      atRetry: { personal: 'P', renamed: 'E' },
      current: { personal: 'P', renamed: 'E2' },
      times: { renamed: stamp(AFTER) },
    },
  ])('keeps a page $case', (c) => {
    expect(decide(c)).toEqual({ add: [], remove: [] });
  });

  const renamedInRun = { atRetry: moved, times: { renamed: stamp(BEFORE, IN_RUN) } };

  it('takes both names of a tracked page renamed in the run', () => {
    expect(decide(renamedInRun)).toEqual({ add: ['renamed'], remove: ['legacy'] });
  });

  it('takes both names of an untracked page another record names', () => {
    expect(decide({ ...renamedInRun, add: ['legacy'], tracked: [] })).toEqual({
      add: ['renamed'],
      remove: ['legacy'],
    });
  });

  it("takes neither name of the person's own page", () => {
    expect(decide({ ...renamedInRun, tracked: [] })).toEqual({ add: [], remove: [] });
  });

  it('takes a rename of a run that succeeded, with no later dispatch', () => {
    const run = { baseline: old, window: WINDOW, ...SUCCEEDED };
    const times = { personal: stamp(BEFORE), renamed: stamp(BEFORE, IN_RUN) };
    expect(
      decideReviewPages({
        runs: [run],
        current: moved,
        times,
        add: new Set(),
        tracked: new Set(['legacy']),
      }),
    ).toEqual({ add: ['renamed'], remove: ['legacy'] });
  });

  it('still removes a page the run deleted beside the one it renamed', () => {
    const first = { baseline: { ...old, extra: 'X' } };
    expect(decide({ ...renamedInRun, first }).remove).toEqual(['legacy', 'extra']);
  });

  it('passes over a gone page onboarding may not commit for a tracked one of the same bytes', () => {
    const times = { renamed: stamp(BEFORE, IN_RUN) };
    const first = { baseline: { 'a-personal': 'S', 'z-managed': 'S' } };
    expect(decide({ atRetry: { renamed: 'S' }, times, first, tracked: ['z-managed'] })).toEqual({
      add: ['renamed'],
      remove: ['z-managed'],
    });
  });

  it('pairs each gone page once, in name order', () => {
    const copies = { 'new-b': 'S', 'new-a': 'S' };
    const times = { 'new-a': stamp(BEFORE, IN_RUN), 'new-b': stamp(BEFORE, IN_RUN) };
    const first = { baseline: { gone: 'S' } };
    expect(decide({ atRetry: copies, times, first, tracked: ['gone'] })).toEqual({
      add: ['new-a'],
      remove: ['gone'],
    });
  });
});

// A window's end is a Date, in whole milliseconds; a file time also holds a fraction of one.
describe('decideReviewPages: the millisecond a run ended', () => {
  const inLastMs = WINDOW.to + 0.5;

  it.each([
    {
      case: 'write',
      page: 'fresh',
      atRetry: { ...old, fresh: 'F' } as Pages,
      at: stamp(inLastMs, BEFORE),
    },
    {
      case: 'rename',
      page: 'renamed',
      atRetry: { personal: 'P', renamed: 'L' } as Pages,
      at: stamp(BEFORE, inLastMs),
    },
  ])('counts a $case made in it', ({ page, atRetry, at }) => {
    expect(decide({ atRetry, times: { [page]: at } }).add).toEqual([page]);
  });

  it('does not count a write made in the next one', () => {
    const times = { fresh: stamp(WINDOW.to + 1) };
    expect(decide({ atRetry: { ...old, fresh: 'F' }, times }).add).toEqual([]);
  });
});

describe('decideReviewPages: a page a 09_3 run moved onto another (T933)', () => {
  const baseline: Pages = { legacy: 'L', other: 'O' };
  const inRun = (...rels: string[]) =>
    Object.fromEntries(rels.map((rel) => [rel, stamp(BEFORE, IN_RUN)]));
  const first = { baseline, window: WINDOW, ...SUCCEEDED };
  const moves = (current: Pages, rels: string[]) =>
    decideReviewPages({
      runs: [first],
      current,
      times: inRun(...rels),
      add: new Set(),
      tracked: new Set(['legacy', 'other']),
    });

  it('takes the page it moved there, and removes its old name', () => {
    expect(moves({ other: 'L' }, ['other'])).toEqual({ add: ['other'], remove: ['legacy'] });
  });

  it('takes the displaced page at its new name too', () => {
    expect(moves({ other: 'L', other2: 'O' }, ['other', 'other2'])).toEqual({
      add: ['other', 'other2'],
      remove: ['legacy'],
    });
  });

  it('takes both pages of a swap', () => {
    expect(moves({ legacy: 'O', other: 'L' }, ['legacy', 'other'])).toEqual({
      add: ['legacy', 'other'],
      remove: [],
    });
  });

  it('removes every earlier name of a page a later run moved on', () => {
    const after = { baseline: { other: 'L' }, window: RETRY_WINDOW, ...FAILED };
    expect(
      decideReviewPages({
        runs: [{ ...first, ...FAILED }, after],
        current: { again: 'L' },
        times: { again: stamp(BEFORE, 300) },
        add: new Set(),
        tracked: new Set(['legacy', 'other']),
      }).remove.sort(),
    ).toEqual(['legacy', 'other']);
  });
});
