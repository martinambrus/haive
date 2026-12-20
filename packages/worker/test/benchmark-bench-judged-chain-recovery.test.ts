import './support/benchmark-enforcement-fake.js';
import { describe, expect, it, vi } from 'vitest';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
import * as controller from '../src/benchmark/run.js';
import { RunRuntimeRefusal } from '../src/benchmark/run-runtime.js';
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: true }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: true }),
}));

setupJudgedChain();

describe('bench run judged recovery', () => {
  it.each(['finalized', 'refused', 'in_flight', 'lost_claim'] as const)(
    'prints every later slot after runtime closure, including %s and not_started',
    async (status) => {
      const w = await world(3);
      const runSlots = controller.runSlots;
      vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => {
        const report = await runSlots(...args);
        expect(report.results).toHaveLength(3);
        const second = report.results[1]!;
        if (status !== 'finalized') {
          if (second.result.status !== 'finalized') throw new Error('missing finalized run');
          second.result =
            status === 'refused'
              ? { status, code: 'proof_refused', detail: 'lease_unavailable' }
              : { status, runId: second.result.runId };
        }
        return { ...report, notStarted: ['held-slot'] };
      });
      const closedRead = vi.fn(() => {
        throw new Error('closed store read');
      });
      w.judgePort.mockImplementation(async () => {
        vi.spyOn(w.store, 'getRun').mockImplementation(closedRead);
        vi.spyOn(w.store, 'listGrades').mockImplementation(closedRead);
        vi.spyOn(w.store, 'getGrade').mockImplementation(closedRead);
        throw new RunRuntimeRefusal('port_construction_failed');
      });
      const result = await w.invoke();
      expect(result.code).toBe(3);
      const runs = [...w.store.runs.values()];
      for (const [index, run] of runs.entries()) {
        if (index === 1 && status !== 'finalized') {
          expect(result.lines).toContainEqual(
            expect.objectContaining({
              result: status === 'lost_claim' ? status : 'refused',
              slotId: run.slotId,
              ...(status === 'in_flight' ? { code: 'recovery_required', runId: run.id } : {}),
              ...(status === 'refused'
                ? { code: 'proof_refused', detail: 'lease_unavailable' }
                : {}),
            }),
          );
        } else {
          expect(result.events).toContainEqual(
            expect.objectContaining({
              experimentId: run.experimentId,
              slotId: run.slotId,
              runId: run.id,
              outcome: 'succeeded',
              gradeState: index === 0 ? 'not_run' : 'unavailable',
              gradeRef: index === 0 ? expect.any(Object) : null,
            }),
          );
          expect(result.lines).toContainEqual({
            result: 'refused',
            code: 'port_construction_failed',
            experimentId: run.experimentId,
            slotId: run.slotId,
            runId: run.id,
          });
        }
      }
      expect(result.lines.at(-1)).toMatchObject({ result: 'not_started', slotIds: ['held-slot'] });
      expect(closedRead).not.toHaveBeenCalled();
      expect(w.judgePort).toHaveBeenCalledOnce();
      expect(w.close).toHaveBeenCalledOnce();
      expect(w.judge.execute).not.toHaveBeenCalled();
    },
  );

  it('keeps the fixed runtime refusal detail in the slot refusal line', async () => {
    const w = await world();
    w.judgePort.mockRejectedValue(new RunRuntimeRefusal('preflight_refused', 'lock_held'));
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual({
      result: 'refused',
      code: 'preflight_refused',
      detail: 'lock_held',
      experimentId: result.events[0]!.experimentId,
      slotId: result.events[0]!.slotId,
      runId: result.events[0]!.runId,
    });
    expect(result.events).toHaveLength(2);
    expect(result.lines.filter((l) => l.code === 'preflight_refused')).toEqual(
      result.events.map((e) => ({
        result: 'refused',
        code: 'preflight_refused',
        detail: 'lock_held',
        experimentId: e.experimentId,
        slotId: e.slotId,
        runId: e.runId,
      })),
    );
    expect(w.close).toHaveBeenCalledOnce();
    expect(w.judge.execute).not.toHaveBeenCalled();
  });

  it.each(['calibration', 'candidate'] as const)(
    'reports stamped unfinished %s work without re-sending it',
    async (kind) => {
      const w = await world();
      const first = await w.invoke();
      expect(first.code).toBe(0);
      const row = [...w.judges.rows.values()].find((r) => r.kind === kind)!;
      row.outcome = null;
      row.result = null;
      row.endedAt = null;
      for (const [id, grade] of w.store.grades)
        if (grade.breakdown.coverage?.judged) w.store.grades.delete(id);
      vi.mocked(w.judge.execute).mockClear();
      const resumed = await w.invoke(first.events[0]!.experimentId);
      expect(resumed.code).toBe(3);
      expect(resumed.lines).toContainEqual(expect.objectContaining({ code: 'recovery_required' }));
      expect(w.judge.execute).not.toHaveBeenCalled();
      expect(w.judge.prove).toHaveBeenCalledTimes(18);
    },
  );

  it.each(['construction', 'proof'] as const)(
    'preserves pending grades and closes once on %s refusal',
    async (mode) => {
      const w = await world();
      const blockedReads: Array<{ mockRestore(): void }> = [];
      if (mode === 'construction')
        w.judgePort.mockImplementation(async () => {
          blockedReads.push(
            vi.spyOn(w.store, 'getRun').mockRejectedValue(new Error('closed store')),
            vi.spyOn(w.store, 'listGrades').mockRejectedValue(new Error('closed store')),
          );
          throw new RunRuntimeRefusal('port_construction_failed');
        });
      else vi.mocked(w.judge.prove!).mockResolvedValue({ ok: false, code: 'lease_unavailable' });
      const result = await w.invoke();
      expect(result.code).toBe(3);
      expect(result.lines).toContainEqual(
        expect.objectContaining({
          code: mode === 'construction' ? 'port_construction_failed' : 'proof_refused',
        }),
      );
      expect(result.events[0]).toMatchObject({
        outcome: 'succeeded',
        gradeState: 'not_run',
        gradeRef: expect.any(Object),
      });
      expect(w.store.grades.size).toBeGreaterThan(0);
      expect([...w.store.runs.values()].every((r) => r.outcome === 'succeeded')).toBe(true);
      expect(w.judge.execute).not.toHaveBeenCalled();
      expect(w.close).toHaveBeenCalledOnce();
      for (const read of blockedReads) read.mockRestore();
      w.judgePort.mockResolvedValue(w.judge);
      vi.mocked(w.judge.prove!).mockResolvedValue({ ok: true, proof: { release: w.release } });
      const resumed = await w.invoke(result.events[0]!.experimentId);
      expect(resumed.code).toBe(0);
      expect(resumed.events.every((e) => e.gradeState === 'graded')).toBe(true);
      expect(w.close).toHaveBeenCalledTimes(2);
    },
  );
});
