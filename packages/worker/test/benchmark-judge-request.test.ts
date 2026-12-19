import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildCandidateJudgeRequest,
  createCandidateBindingPort,
  MAX_GRADE_PAGES,
} from '../src/benchmark/judge-request.js';
import { JudgeRefusalTally } from '../src/benchmark/judge-admission.js';
import { familyMap, judgeItems } from './support/benchmark-judge-admission-fixture.js';
import { CONTESTANT } from './support/benchmark-judge-evidence-fixture.js';
import {
  bindingStore,
  KEY_HASH,
  pendingCoverage,
  pendingGrade,
  UNIT_ID,
} from './support/benchmark-judge-request-fixture.js';

const setup = () => {
  const experimentId = randomUUID();
  const { store, run } = bindingStore(experimentId);
  const port = createCandidateBindingPort(store, familyMap);
  return {
    experimentId,
    store,
    run,
    port,
    bind: () => port.bind({ experimentId, targetRunId: run.id }),
  };
};
const refusal = async (r: ReturnType<ReturnType<typeof setup>['bind']>) => {
  const v = await r;
  return v.ok ? 'ok' : v.code;
};

describe('candidate binding derivation', () => {
  it.each([{ name: 'amp' }, { cli: 'codex', name: 'amp' }])(
    'reads the frozen provider CLI without changing its bytes: %j',
    async (provider) => {
      const t = setup();
      t.run.snapshot.providerSnapshot = {
        name: provider.name,
        ...(provider.cli ? { cli: provider.cli } : {}),
      };
      const before = JSON.stringify(t.run.snapshot);
      const result = await t.bind();
      expect(result).toMatchObject({ ok: true, binding: { cli: provider.cli ?? provider.name } });
      expect(JSON.stringify(t.run.snapshot)).toBe(before);
    },
  );

  it('binds the stored run, its pack author and the stored pending items', async () => {
    const t = setup();
    const r = await t.bind();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.binding).toMatchObject({
      targetRunId: t.run.id,
      unitId: UNIT_ID,
      contestant: { servedModel: CONTESTANT, family: 'anthropic' },
      packAuthorFamily: 'openai',
    });
    expect(r.binding.items).toEqual(judgeItems());
    expect(r.binding.grade.keyHash).toBe(KEY_HASH);
  });

  it('run_missing: unknown run, or a run of another experiment', async () => {
    const t = setup();
    expect(
      await refusal(t.port.bind({ experimentId: t.experimentId, targetRunId: randomUUID() })),
    ).toBe('run_missing');
    expect(await refusal(t.port.bind({ experimentId: randomUUID(), targetRunId: t.run.id }))).toBe(
      'run_missing',
    );
  });
  it('run_not_succeeded', async () => {
    const t = setup();
    const failed = t.store.addRun({ outcome: 'failed' });
    expect(
      await refusal(t.port.bind({ experimentId: t.experimentId, targetRunId: failed.id })),
    ).toBe('run_not_succeeded');
  });
  it('pack_missing', async () => {
    const t = setup();
    t.store.packs.length = 0;
    expect(await refusal(t.bind())).toBe('pack_missing');
  });
  it('author_family_unavailable: human author, and a family outside the canonical set', async () => {
    for (const generator of [
      { kind: 'human', family: null, model: null },
      { kind: 'model', family: 'not-a-family', model: 'm' },
    ]) {
      const t = setup();
      t.store.packs.length = 0;
      t.store.addPack(generator);
      expect(await refusal(t.bind())).toBe('author_family_unavailable');
    }
  });
  it('contestant_unknown: a served model outside the family map', async () => {
    const t = setup();
    const odd = t.store.addRun({ result: { servedModel: 'model-not-in-map' } as never });
    expect(await refusal(t.port.bind({ experimentId: t.experimentId, targetRunId: odd.id }))).toBe(
      'contestant_unknown',
    );
  });
  it('grade_missing: no pending grade, a graded one only, or another grader version', async () => {
    for (const grades of [
      [],
      [pendingGrade({ status: 'graded' as never })],
      [pendingGrade({ graderVersion: 'older-grader' })],
      [pendingGrade({ coverage: pendingCoverage(judgeItems(), { gradingStatus: 'graded' }) })],
    ]) {
      const t = setup();
      t.store.grades = grades;
      expect(await refusal(t.bind())).toBe('grade_missing');
    }
  });
  it('grade_ambiguous: two pending grades whose items differ', async () => {
    const t = setup();
    const other = judgeItems().map((i, n) => (n === 0 ? { ...i, fact: 'another fact' } : i));
    t.store.grades.push(pendingGrade({ coverage: pendingCoverage(other) }));
    expect(await refusal(t.bind())).toBe('grade_ambiguous');
  });
  it('two pending grades with identical items bind', async () => {
    const t = setup();
    t.store.grades.push(pendingGrade());
    expect(await refusal(t.bind())).toBe('ok');
  });
  it('grade_malformed: items that fail the strict mirror', async () => {
    for (const items of [
      'not an array',
      judgeItems().map((i) => ({ ...i, surprise: 1 })),
      judgeItems().map((i) => ({ ...i, penalty: 'no' })),
    ]) {
      const t = setup();
      t.store.grades = [pendingGrade({ coverage: pendingCoverage(items) })];
      expect(await refusal(t.bind())).toBe('grade_malformed');
    }
  });
  it('run_mismatch: the pending grade belongs to another unit, key or run', async () => {
    for (const over of [
      pendingGrade({ coverage: pendingCoverage(judgeItems(), { unitId: 'unit-other' }) }),
      pendingGrade({ coverage: pendingCoverage(judgeItems(), { keyHash: 'f'.repeat(64) }) }),
      pendingGrade({ runId: randomUUID() }),
    ]) {
      const t = setup();
      t.store.grades = [over];
      expect(await refusal(t.bind())).toBe('run_mismatch');
    }
  });
  it('pages the grade list with a bound', async () => {
    const t = setup();
    t.store.pageSize = 1;
    t.store.grades = [
      ...Array.from({ length: 5 }, () => pendingGrade({ status: 'graded' as never })),
      pendingGrade(),
    ];
    expect(await refusal(t.bind())).toBe('ok');
  });
  it('maxGradePages bounds the page loop, and its default is pinned', async () => {
    expect(MAX_GRADE_PAGES).toBe(10);
    const t = setup();
    t.store.pageSize = 1;
    t.store.grades = [pendingGrade({ status: 'graded' as never }), pendingGrade()];
    const bindWith = (maxGradePages?: number) =>
      refusal(
        createCandidateBindingPort(
          t.store,
          familyMap,
          maxGradePages === undefined ? undefined : { maxGradePages },
        ).bind({ experimentId: t.experimentId, targetRunId: t.run.id }),
      );
    expect(await bindWith(1)).toBe('grade_ambiguous');
    expect(await bindWith(2)).toBe('ok');
    expect(await bindWith()).toBe('ok');
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => createCandidateBindingPort(t.store, familyMap, { maxGradePages: bad })).toThrow(
        RangeError,
      );
    }
  });
});

describe('buildCandidateJudgeRequest', () => {
  const input = (t: ReturnType<typeof setup>, over: Record<string, unknown> = {}) => ({
    experimentId: t.experimentId,
    targetRunId: t.run.id,
    context: 'synthetic context',
    seed: 'seed-1',
    runLabels: [] as string[],
    cellId: 'cell-1',
    tally: new JudgeRefusalTally(),
    map: familyMap,
    ...over,
  });
  it('derives eligibility and items from the stored run and pack', async () => {
    const t = setup();
    const r = await buildCandidateJudgeRequest(t.port, input(t));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.targetRunId).toBe(t.run.id);
    expect(r.items).toEqual(judgeItems());
    expect(r.eligibility).toEqual({
      contestant: { servedModel: CONTESTANT, cli: 'unknown', observedModels: [CONTESTANT] },
      packAuthorFamily: 'openai',
    });
    expect(r.built.prompt.length).toBeGreaterThan(0);
  });
  it('uses a string cli of the provider snapshot', async () => {
    const t = setup();
    const run = t.store.addRun({
      snapshot: { unitId: UNIT_ID, providerSnapshot: { cli: 'claude' } } as never,
    });
    const r = await buildCandidateJudgeRequest(t.port, { ...input(t), targetRunId: run.id });
    expect(r.ok && r.eligibility.contestant.cli).toBe('claude');
  });
  it('returns the binding refusal code', async () => {
    const t = setup();
    t.store.grades = [];
    expect(await buildCandidateJudgeRequest(t.port, input(t))).toEqual({
      ok: false,
      code: 'grade_missing',
    });
  });
  it('prompt_refused and labels_unbounded are counted per cell', async () => {
    const t = setup();
    const tally = new JudgeRefusalTally();
    expect(
      await buildCandidateJudgeRequest(t.port, {
        ...input(t, { tally }),
        runLabels: Array.from({ length: 10 }, (_, i) => `label-${i}`),
        maxLabels: 2,
      }),
    ).toEqual({ ok: false, code: 'labels_unbounded' });
    expect(tally.counts()).toEqual({ 'cell-1': { labels_unbounded: 1 } });
  });
});
