import './support/benchmark-enforcement-fake.js';
import { describe, expect, it, vi } from 'vitest';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import * as controller from '../src/benchmark/run.js';
import { CONTESTANT } from './support/benchmark-judge-evidence-fixture.js';
import * as requests from '../src/benchmark/judge-request.js';
import * as calibrationGate from '../src/benchmark/judge-calibration.js';
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: true }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: true }),
}));

setupJudgedChain();

describe('bench run judged chain', () => {
  it.each(['eligibility', 'success', 'quality'] as const)(
    'T871-6 scopes %s calibration memo correctly across contestant families',
    async (mode) => {
      const w = await world();
      const calibrate = vi.spyOn(calibrationGate, 'runCalibrationUnit');
      const runSlots = controller.runSlots;
      vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => {
        const ran = await runSlots(...args);
        for (const [index, entry] of ran.results.entries()) {
          const res = entry.result;
          if (res.status !== 'finalized') continue;
          const model =
            index === 0
              ? mode === 'eligibility'
                ? 'contestant-zai'
                : 'judge-served-b'
              : CONTESTANT;
          res.result.servedModel = model;
          w.store.runs.get(res.runId)!.result!.servedModel = model;
        }
        return ran;
      });
      if (mode === 'quality') {
        const execute = vi.mocked(w.judge.execute).getMockImplementation()!;
        vi.mocked(w.judge.execute).mockImplementation(async (req, opts) => {
          const evidence = await execute(req, opts);
          const reply = JSON.parse(evidence.outcome!.rawOutput!);
          reply.verdicts[0].verdict = 'unclear';
          evidence.outcome!.rawOutput = canonicalJson(reply);
          return evidence;
        });
      }
      const result = await w.invoke();
      expect(result.events).toHaveLength(2);
      expect(result.code).toBe(mode === 'success' ? 0 : 3);
      expect(calibrate).toHaveBeenCalledTimes(mode === 'eligibility' ? 2 : 1);
      expect(w.judge.execute).toHaveBeenCalledTimes(
        mode === 'eligibility' ? 16 : mode === 'quality' ? 14 : 18,
      );
      expect(result.events.map((e) => e.gradeState)).toEqual(
        mode === 'quality'
          ? ['not_run', 'not_run']
          : mode === 'eligibility'
            ? ['not_run', 'graded']
            : ['graded', 'graded'],
      );
      if (mode === 'eligibility') {
        expect(result.lines.filter((l) => l.code === 'family_excluded')).toHaveLength(1);
        expect(
          calibrate.mock.calls.map(([, input]) => input.eligibility.contestant.servedModel),
        ).toEqual(['contestant-zai', CONTESTANT]);
      }
      expect([...w.judges.rows.values()].filter((r) => r.kind === 'calibration')).toHaveLength(14);
      expect(new Set(vi.mocked(w.judge.execute).mock.calls.map(([r]) => r.slotId)).size).toBe(
        vi.mocked(w.judge.execute).mock.calls.length,
      );
      expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it('calibrates once, qualifies and combines both admitted pairs before reporting the stored heads', async () => {
    const w = await world();
    const qualification = vi.spyOn(calibrationGate, 'checkQualification');
    const buildRequest = requests.buildCandidateJudgeRequest;
    const requestSpy = vi
      .spyOn(requests, 'buildCandidateJudgeRequest')
      .mockImplementation(async (...args) => {
        if (requestSpy.mock.calls.length === 1) {
          expect(qualification).not.toHaveBeenCalled();
          expect(w.judgePort).not.toHaveBeenCalled();
          expect(w.judges.rows.size).toBe(0);
        }
        expect(args[1].runLabels).toEqual([
          args[1].targetRunId,
          w.store.runs.get(args[1].targetRunId)!.slotId,
        ]);
        expect(args[1].context).toBe(w.calibration.basis.unit.context);
        return buildRequest(...args);
      });
    const result = await w.invoke();
    expect(result.code).toBe(0);
    expect(requestSpy).toHaveBeenCalledTimes(2);
    expect(qualification).toHaveBeenCalledOnce();
    expect(result.events).toHaveLength(2);
    const calibrationRows = [...w.judges.rows.values()].filter((r) => r.kind === 'calibration');
    expect(calibrationRows).toHaveLength(14);
    expect(w.judge.execute).toHaveBeenCalledTimes(18);
    expect(w.judge.prove).toHaveBeenCalledTimes(18);
    expect(w.release).toHaveBeenCalledTimes(18);
    expect(w.calls.slice(0, 2)).toEqual(result.events.map((e) => 'contestant:' + e.slotId));
    for (const event of result.events) {
      expect(event.gradeState).toBe('graded');
      const grade = await w.store.getGrade(
        event.runId,
        GRADER_VERSION,
        event.gradeRef!.keyHash,
        event.gradeRef!.replayIdentity,
      );
      const rows = [...w.judges.rows.values()].filter((r) => r.targetRunId === event.runId);
      expect(grade!.breakdown.coverage!.judged).toMatchObject({
        observationIds: rows.map((r) => r.id),
      });
      expect(w.calls.indexOf('contestant:' + event.slotId)).toBeGreaterThanOrEqual(0);
      expect(w.calls.indexOf('contestant:' + event.slotId)).toBeLessThan(
        w.calls.indexOf('judge:' + rows[0]!.slotId),
      );
    }
    expect(
      result.lines.some((l) => l.code === 'prompt_changed' || l.code === 'context_mismatch'),
    ).toBe(false);
    expect(w.close).toHaveBeenCalledOnce();
    const before = [...w.judges.rows.values()];
    const resumed = await w.invoke(result.events[0]!.experimentId);
    expect(resumed.code).toBe(0);
    expect(resumed.events).toEqual(result.events);
    expect([...w.judges.rows.values()]).toEqual(before);
    expect(w.judge.execute).toHaveBeenCalledTimes(18);
    expect(w.port.execute).toHaveBeenCalledTimes(2);
  });

  it('resumes one missing candidate without sending finalized calibration or its sibling again', async () => {
    const w = await world();
    const first = await w.invoke();
    expect(first.code).toBe(0);
    const missing = [...w.judges.rows.values()].find(
      (r) => r.kind === 'candidate' && r.repeatIndex === 1,
    )!;
    w.judges.rows.delete(missing.id);
    for (const [id, grade] of w.store.grades)
      if (grade.runId === missing.targetRunId && grade.breakdown.coverage?.judged)
        w.store.grades.delete(id);
    vi.mocked(w.judge.execute).mockClear();
    vi.mocked(w.judge.prove!).mockClear();
    const resumed = await w.invoke(first.events[0]!.experimentId);
    expect(resumed.code).toBe(0);
    expect(resumed.events.every((e) => e.gradeState === 'graded')).toBe(true);
    expect(w.judge.execute).toHaveBeenCalledOnce();
    expect(w.judge.prove).toHaveBeenCalledOnce();
    expect(vi.mocked(w.judge.execute).mock.calls[0]![0].slotId).toBe(missing.slotId);
  });

  it.each(['failed', 'excluded', 'deterministic'] as const)(
    'makes zero judge calls for %s contestants',
    async (mode) => {
      const w = await world();
      const execute = vi.mocked(w.port.execute).getMockImplementation()!;
      if (mode === 'deterministic')
        w.deps.replay = {
          grade: () => ({
            identity: sha256('deterministic'),
            grade: {
              schemaVersion: 1,
              graderVersion: GRADER_VERSION,
              status: 'graded',
              score: 100,
              checks: [],
              trapRecall: null,
              precision: { value: null, provisional: false },
              unmatchedClaims: [],
              coverage: null,
              touchedTests: [],
            },
          }),
        };
      else
        vi.spyOn(w.port, 'execute').mockImplementation(async (req, opts) => {
          const evidence = await execute(req, opts);
          if (mode === 'failed') evidence.outcome!.exitCode = 1;
          else evidence.outcome!.evidence!.cleanup!.status = 'unknown';
          return evidence;
        });
      const result = await w.invoke();
      expect(result.events).toHaveLength(2);
      if (mode === 'deterministic')
        expect(result.events.every((e) => e.gradeState === 'graded')).toBe(true);
      else
        expect(result.events.every((e) => e.gradeState === 'not_run' && e.gradeRef === null)).toBe(
          true,
        );
      expect(w.judgePort).not.toHaveBeenCalled();
      expect(w.judge.execute).not.toHaveBeenCalled();
      expect(w.judges.rows.size).toBe(0);
    },
  );

  it('stops at unqualified calibration without reserving any candidate', async () => {
    const w = await world();
    const execute = vi.mocked(w.judge.execute).getMockImplementation()!;
    vi.spyOn(w.judge, 'execute').mockImplementation(async (req, opts) => {
      const evidence = await execute(req, opts);
      const reply = JSON.parse(evidence.outcome!.rawOutput!);
      reply.verdicts[0].verdict = 'unclear';
      evidence.outcome!.rawOutput = canonicalJson(reply);
      return evidence;
    });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'unqualified', detail: 'wrong_enum,order_flip' }),
    );
    expect([...w.judges.rows.values()].every((r) => r.kind === 'calibration')).toBe(true);
    expect(w.judge.execute).toHaveBeenCalledTimes(14);
    expect(result.events.every((e) => e.gradeState === 'not_run' && e.gradeRef !== null)).toBe(
      true,
    );
  });
});
