import './support/benchmark-enforcement-fake.js';
import { describe, expect, it, vi } from 'vitest';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
import * as controller from '../src/benchmark/run.js';
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: true }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: true }),
}));

setupJudgedChain();

describe('bench run judged lifecycle', () => {
  it.each([
    ['calibration', 'SIGINT'],
    ['calibration', 'SIGTERM'],
    ['candidate', 'SIGINT'],
    ['candidate', 'SIGTERM'],
  ] as const)('starts no send after %s abort via %s', async (kind, signal) => {
    const w = await world();
    const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
    const execute = vi.mocked(w.judge.execute).getMockImplementation()!;
    const afterAbort: string[] = [];
    let aborted = false;
    vi.mocked(w.judge.execute).mockImplementation(async (req, opts) => {
      if (opts.signal?.aborted) afterAbort.push(req.slotId);
      const evidence = await execute(req, opts);
      if (!aborted && w.judges.rows.get(req.observationId)!.kind === kind) {
        aborted = true;
        process.emit(signal);
      }
      return evidence;
    });
    const result = await w.invoke();
    expect(aborted).toBe(true);
    expect(result.code).toBe(3);
    expect(afterAbort).toEqual([]);
    expect(w.judge.execute).toHaveBeenCalledTimes(kind === 'calibration' ? 1 : 15);
    expect(w.judge.prove).toHaveBeenCalledTimes(kind === 'calibration' ? 1 : 15);
    expect(w.judges.rows.size).toBe(kind === 'calibration' ? 1 : 15);
    expect(w.close).toHaveBeenCalledOnce();
    expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
    expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
  });

  it('resumes a reserved unsent candidate exactly once with the same observation id', async () => {
    const w = await world();
    const prove = vi.mocked(w.judge.prove!).getMockImplementation()!;
    let reservedId: string | undefined;
    vi.mocked(w.judge.prove!).mockImplementation(async (req, opts) => {
      const row = w.judges.rows.get(req.observationId)!;
      if (!reservedId && row.kind === 'candidate' && row.repeatIndex === 1) {
        reservedId = row.id;
        return { ok: false, code: 'lease_unavailable' };
      }
      return prove(req, opts);
    });
    const first = await w.invoke();
    expect(first.code).toBe(3);
    expect(first.lines).toContainEqual(expect.objectContaining({ code: 'proof_refused' }));
    expect(reservedId).toBeDefined();
    const reserved = w.judges.rows.get(reservedId!)!;
    expect(reserved).toMatchObject({ outcome: null, dispatchedAt: null, result: null });
    expect(w.judge.execute).toHaveBeenCalledTimes(17);
    expect(w.judges.rows.size).toBe(18);
    vi.mocked(w.judge.execute).mockClear();
    vi.mocked(w.judge.prove!).mockClear();
    vi.mocked(w.judges.reserveObservation).mockClear();
    const resumed = await w.invoke(first.events[0]!.experimentId);
    expect(resumed.code).toBe(0);
    expect(resumed.events.every((e) => e.gradeState === 'graded')).toBe(true);
    expect(w.judge.execute).toHaveBeenCalledOnce();
    expect(w.judge.prove).toHaveBeenCalledOnce();
    expect(vi.mocked(w.judge.execute).mock.calls[0]![0]).toMatchObject({
      observationId: reservedId,
      slotId: reserved.slotId,
    });
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
    expect(w.judges.rows.get(reservedId!)!.outcome).toBe('completed');
    expect(w.close).toHaveBeenCalledTimes(2);
  });

  it('uses the real binding guard to refuse an unknown contestant before any judge call', async () => {
    const w = await world();
    const runSlots = controller.runSlots;
    vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => {
      const result = await runSlots(...args);
      for (const row of w.store.runs.values())
        row.result = { ...row.result!, servedModel: 'unmapped-synthetic-model' };
      return result;
    });
    const result = await w.invoke();
    expect(result.code).toBe(3);
    expect(result.events).toHaveLength(2);
    expect(result.events.every((e) => e.gradeState === 'not_run' && e.gradeRef !== null)).toBe(
      true,
    );
    expect(result.lines.filter((l) => l.code === 'contestant_unknown')).toHaveLength(2);
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judge.prove).not.toHaveBeenCalled();
    expect(w.judge.execute).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
    expect(w.judges.rows.size).toBe(0);
    expect(w.close).toHaveBeenCalledOnce();
  });
});
