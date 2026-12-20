import { describe, expect, it, vi } from 'vitest';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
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
