import { afterAll, describe, expect, it } from 'vitest';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import { createCandidateBindingPort } from '../src/benchmark/judge-request.js';
import {
  eligibility,
  familyMap,
  judgeBuilt,
  judgeItems,
  judgeWorld,
  removeArtifactDirs,
  SLOTS,
} from './support/benchmark-judge-admission-fixture.js';
import {
  FakeBindingStore,
  pendingCoverage,
  pendingGrade,
} from './support/benchmark-judge-request-fixture.js';

afterAll(removeArtifactDirs);

/** A world whose candidate port is the REAL binding port over the world's own target run, holding
 *  `stored` as its pending items and `family` as the pack author. */
async function boundWorld(stored = judgeItems(), family = 'openai') {
  const w = await judgeWorld(judgeBuilt());
  const rows = new FakeBindingStore(w.store.experimentId);
  rows.addRun({ id: w.target });
  rows.addPack({ kind: 'model', family, model: 'author-model' });
  rows.grades.push(pendingGrade({ coverage: pendingCoverage(stored) }));
  const port = createCandidateBindingPort(rows, familyMap);
  w.deps = w.restart({ bindings: port });
  return Object.assign(w, { binder: port });
}
type Bound = Awaited<ReturnType<typeof boundWorld>>;
const nothingHappened = (w: Bound) => {
  expect(w.store.rows.size).toBe(0);
  expect(w.port.preflightCalls).toBe(0);
  expect(w.port.executeCalls).toBe(0);
};
const anotherRunsItems = () =>
  judgeItems().map((i, n) =>
    n === 0 ? { ...i, fact: 'A fact of some other run', excerpt: 'Another excerpt entirely.' } : i,
  );

describe('candidate requests are bound to the stored run', () => {
  it('a) items that belong to another run are refused before reserving', async () => {
    const w = await boundWorld();
    const res = await runJudgeObservation(w.deps, w.input({ items: anotherRunsItems() }));
    expect(res).toMatchObject({ status: 'refused', code: 'request_unbound', detail: 'items' });
    expect(await w.store.getObservationBySlot(w.store.experimentId, SLOTS.c0)).toBeNull();
    nothingHappened(w);
  });

  it('b) a wrong pack-author family is refused though the judge family would be eligible', async () => {
    const w = await boundWorld(judgeItems(), 'openai');
    const wrong = { ...eligibility, packAuthorFamily: 'zai' as const };
    const res = await runJudgeObservation(w.deps, w.input({ eligibility: wrong }));
    expect(res).toMatchObject({
      status: 'refused',
      code: 'request_unbound',
      detail: 'author_family',
    });
    nothingHappened(w);
  });

  it('a binding refusal is request_unbound with the binding code', async () => {
    const w = await boundWorld([] as never);
    const res = await runJudgeObservation(w.deps, w.input());
    expect(res).toMatchObject({ status: 'refused', code: 'request_unbound' });
    nothingHappened(w);
  });

  it('c) a request built from the stored run is accepted and finalizes', async () => {
    const { buildCandidateJudgeRequest } = await import('../src/benchmark/judge-request.js');
    const { JudgeRefusalTally } = await import('../src/benchmark/judge-admission.js');
    const w = await boundWorld();
    const req = await buildCandidateJudgeRequest(w.binder, {
      experimentId: w.store.experimentId,
      targetRunId: w.target,
      context: 'synthetic context',
      seed: 'seed-1',
      runLabels: [],
      cellId: 'cell-1',
      tally: new JudgeRefusalTally(),
      map: familyMap,
    });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    const res = await runJudgeObservation(
      w.deps,
      w.input({
        built: req.built,
        items: req.items,
        eligibility: req.eligibility,
        targetRunId: req.targetRunId,
      }),
    );
    expect(res.status).toBe('finalized');
    expect(w.port.executeCalls).toBe(1);
  });

  it('d) the same items in another order are accepted', async () => {
    const w = await boundWorld();
    const res = await runJudgeObservation(w.deps, w.input({ items: [...judgeItems()].reverse() }));
    expect(res.status).toBe('finalized');
  });

  it('e) a calibration slot is not bound to a run', async () => {
    const w = await boundWorld(anotherRunsItems());
    const res = await runJudgeObservation(w.deps, w.input({ slotId: SLOTS.cal }));
    expect(res.status).toBe('finalized');
  });
});

describe('fixture sanity', () => {
  it('the world target is the run the binding port reads', async () => {
    const w = await boundWorld();
    const bound = await w.binder.bind({
      experimentId: w.store.experimentId,
      targetRunId: w.target,
    });
    expect(bound.ok).toBe(true);
  });
});
