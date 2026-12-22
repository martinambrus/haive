import './support/benchmark-enforcement-fake.js';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RUN_WAITS } from '../src/benchmark/run-waits.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import * as controller from '../src/benchmark/run.js';
import * as runtimePlan from '../src/benchmark/runtime-plan.js';
import { setupJudgedChain, world } from './support/benchmark-bench-judged-chain-fixture.js';
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: true }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: true }),
}));
setupJudgedChain();
let seed: {
  source: import('@haive/module-benchmarks/store').ExperimentRow;
  rows: import('@haive/module-benchmarks/store').JudgeObservationRow[];
  root: string;
};
beforeAll(async () => {
  const w = await world();
  const fresh = await w.invoke();
  expect(fresh.code).toBe(0);
  seed = {
    source: structuredClone(w.store.experiments.get(fresh.events[0]!.experimentId)!),
    rows: structuredClone([...w.judges.rows.values()].filter((r) => r.kind === 'calibration')),
    root: w.root,
  };
  vi.restoreAllMocks();
});
async function reuseWorld() {
  const w = await world();
  const source = structuredClone(seed.source);
  const sourceRows = structuredClone(seed.rows);
  w.store.experiments.set(source.id, structuredClone(source));
  const read = vi.fn(async () => ({
    ok: true as const,
    experiment: source,
    rows: structuredClone(sourceRows),
  }));
  Object.assign(w.judges, { readCalibrationSet: read });
  const bySlot = w.judges.getObservationBySlot.bind(w.judges);
  vi.spyOn(w.judges, 'getObservationBySlot').mockImplementation(async (id, slot) =>
    id === source.id
      ? structuredClone(sourceRows.find((r) => r.slotId === slot) ?? null)
      : bySlot(id, slot),
  );
  vi.spyOn(runtimePlan, 'buildRuntimePlan').mockImplementation(w.buildRuntimePlan);
  const sourceFlags = ['--calibration-source', source.id, '--calibration-artifact-root', seed.root];
  const call = async (args: string[], deps: Partial<BenchDeps> = {}) => {
    const lines: Record<string, any>[] = [];
    const code = await runBenchCommand(args, {
      ...w.deps,
      ...deps,
      stdout: (line) => lines.push(JSON.parse(line)),
      stderr: () => {},
    });
    return { code, lines };
  };
  const baseArgs = w.args.slice(1);
  const planning = [
    'dry-plan',
    ...baseArgs.filter(
      (_, i) =>
        !['--registry-dir', '--artifact-root', '--account-ref', '--approved-plan-hash'].includes(
          baseArgs[i % 2 === 0 ? i : i - 1]!,
        ),
    ),
    ...sourceFlags,
  ];
  const dry = await call(planning);
  expect(dry.code).toBe(0);
  const approved = dry.lines[0]!;
  Object.assign(w.judges.policy, structuredClone(w.store.experiments.get(source.id)!.policy), {
    calibrationSource: approved.plan.calibrationSource,
    admission: {
      ...w.judges.policy.admission,
      planHash: approved.planHash,
      judgeSlots: approved.plan.judgeSlots,
    },
  });
  w.judges.rows.clear();
  vi.mocked(w.judge.execute).mockClear();
  vi.mocked(w.port.execute).mockClear();
  vi.mocked(w.judges.reserveObservation).mockClear();
  const args = [...w.args, ...sourceFlags];
  args[args.indexOf('--approved-plan-hash') + 1] = approved.planHash;
  return { ...w, source, sourceRows, read, call, args, approved, planning };
}

describe('reuse through bench commands and admission', () => {
  it('uses zero calibration reservations/sends, keeps candidate admission, resumes and replays without spend', async () => {
    const w = await reuseWorld();
    expect(w.approved.calibration).toMatchObject({ mode: 'reused', callsAvoided: 14, controls: 7 });
    const ran = await w.call(w.args);
    expect(ran.code).toBe(0);
    const experimentId = ran.lines.find((l) => l.result === 'experiment')!.experimentId;
    expect(w.judge.execute).toHaveBeenCalledTimes(4);
    expect(w.port.execute).toHaveBeenCalledTimes(2);
    expect(w.judges.reserveObservation).toHaveBeenCalledTimes(4);
    expect([...w.judges.rows.values()].every((r) => r.kind === 'candidate')).toBe(true);
    const source = w.approved.plan.calibrationSource;
    for (const event of ran.lines.filter((l) => l.gradeRef)) {
      const grade = await w.store.getGrade(
        event.runId,
        GRADER_VERSION,
        event.gradeRef.keyHash,
        event.gradeRef.replayIdentity,
      );
      expect(grade!.breakdown.coverage!.judged).toMatchObject({
        calibration: {
          sourceExperimentId: w.source.id,
          evidenceDigest: source.evidenceDigest,
          observationIds: source.observationIds,
        },
      });
    }
    const freshStatus = await w.call(['status', '--experiment', w.source.id]);
    expect(freshStatus.lines[0]!.calibration.mode).toBe('fresh');
    const before = canonicalJson([...w.judges.rows.values()]);
    expect((await w.call([...w.args, '--experiment', experimentId])).code).toBe(0);
    expect(canonicalJson([...w.judges.rows.values()])).toBe(before);
    const runId = ran.lines.find((l) => l.gradeRef)!.runId;
    const replay = await w.call([
      'replay',
      '--run',
      runId,
      '--grader-version',
      GRADER_VERSION,
      '--artifact-root',
      w.root,
    ]);
    expect(replay.code).toBe(0);
    expect(replay.lines[0]!.gradeIdentity).toBe(
      ran.lines.find((l) => l.runId === runId && l.gradeRef)!.gradeRef.replayIdentity,
    );
    expect(w.judge.execute).toHaveBeenCalledTimes(4);
    expect(w.port.execute).toHaveBeenCalledTimes(2);
    const status = await w.call(['status', '--experiment', experimentId]);
    expect(status.lines[0]!.calibration).toMatchObject({
      mode: 'reused',
      sourceExperimentId: w.source.id,
      observationIds: source.observationIds,
    });
  });
  it.each(['tampered', 'deleted'] as const)(
    'refuses a source %s after planning before runtime open or reservation',
    async (mode) => {
      const w = await reuseWorld();
      if (mode === 'deleted')
        w.read.mockResolvedValue({ ok: false, code: 'source_missing' } as never);
      else w.sourceRows[0]!.request.artifactRef = 'artifact:changed';
      const open = vi.fn(w.deps.openRunRuntime);
      const reservations = w.store.runs.size;
      const refused = await w.call(w.args, { openRunRuntime: open });
      expect(refused.code).toBe(3);
      expect(refused.lines).toContainEqual(
        expect.objectContaining({
          code: mode === 'deleted' ? 'source_missing' : 'artifact_invalid_ref',
        }),
      );
      expect(open).not.toHaveBeenCalled();
      expect(w.store.runs.size).toBe(reservations);
      expect(w.judges.rows.size).toBe(0);
      expect(w.judge.execute).not.toHaveBeenCalled();
      expect(w.port.execute).not.toHaveBeenCalled();
    },
  );
  it('revalidates the pinned digest from input before execution', async () => {
    const w = await reuseWorld();
    const inputPath = w.args[w.args.indexOf('--input') + 1]!;
    const input = JSON.parse(await readFile(inputPath, 'utf8'));
    input.calibrationSource = w.approved.plan.calibrationSource;
    const pinnedPath = path.join(w.root, 'pinned-input.json');
    await writeFile(pinnedPath, JSON.stringify(input));
    const args = [...w.args];
    args[args.indexOf('--input') + 1] = pinnedPath;
    w.sourceRows[0]!.request.artifactRef = 'artifact:changed';
    const open = vi.fn(w.deps.openRunRuntime);
    const refused = await w.call(args, { openRunRuntime: open });
    expect(refused).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code: 'evidence_mismatch' }],
    });
    expect(open).not.toHaveBeenCalled();
    expect(w.store.runs.size).toBe(0);
  });
  it('bounds a source-store open and closes a handle that arrives after refusal', async () => {
    const w = await reuseWorld();
    const opened = Promise.withResolvers<void>();
    const close = vi.fn(async () => {});
    const late = Promise.withResolvers<{
      readCalibrationSet: typeof w.read;
      close: typeof close;
    }>();
    vi.useFakeTimers();
    try {
      const pending = w.call(w.planning, {
        openCalibrationStore: () => {
          opened.resolve();
          return late.promise;
        },
        runWaits: { ...RUN_WAITS, openMs: 10 },
      });
      await opened.promise;
      await vi.advanceTimersByTimeAsync(10);
      expect(await pending).toMatchObject({
        code: 3,
        lines: [{ result: 'refused', code: 'database_unavailable' }],
      });
      late.resolve({ readCalibrationSet: w.read, close });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('rechecks source between candidate preflight and reservation', async () => {
    const w = await reuseWorld();
    const preflight = vi.mocked(w.judge.preflight).getMockImplementation()!;
    vi.spyOn(w.judge, 'preflight').mockImplementation(async (...args) => {
      const result = await preflight(...args);
      w.read.mockResolvedValue({ ok: false, code: 'source_missing' } as never);
      return result;
    });
    const ran = await w.call(w.args);
    expect(ran.code).toBe(3);
    expect(ran.lines).toContainEqual(expect.objectContaining({ code: 'source_missing' }));
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
    expect(w.judge.execute).not.toHaveBeenCalled();
  });
  it('rechecks source between contestant preflight and run reservation', async () => {
    const w = await reuseWorld();
    const preflight = w.port.preflight.bind(w.port);
    vi.spyOn(w.port, 'preflight').mockImplementation(async (req) => {
      w.read.mockResolvedValue({ ok: false, code: 'source_missing' } as never);
      return preflight(req);
    });
    const ran = await w.call(w.args);
    expect(ran.code).toBe(3);
    expect(ran.lines).toContainEqual(
      expect.objectContaining({ result: 'refused', detail: 'source_missing' }),
    );
    expect(w.store.runs.size).toBe(0);
    expect(w.port.execute).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
  });
  it('does not let a contestant of another family inherit a family refusal', async () => {
    const w = await reuseWorld();
    const runSlots = controller.runSlots;
    vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => {
      const ran = await runSlots(...args);
      const first = ran.results[0]!.result;
      if (first.status === 'finalized') {
        first.result.servedModel = 'contestant-zai';
        w.store.runs.get(first.runId)!.result!.servedModel = 'contestant-zai';
      }
      return ran;
    });
    const ran = await w.call(w.args);
    expect(ran.lines.filter((l) => l.code === 'family_ineligible')).toHaveLength(1);
    expect(w.judge.execute).toHaveBeenCalledTimes(2);
  });
});
