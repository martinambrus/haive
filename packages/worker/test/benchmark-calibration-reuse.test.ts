import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { calibrationEvidenceDigest } from '@haive/module-benchmarks/calibration-source';
import { calculateReport } from '@haive/module-benchmarks/report';
import { ArtifactRefusal, ArtifactStore } from '../src/benchmark/artifacts.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import { readCohortPlan } from '../src/benchmark/cohort-check.js';
import { isExportable } from '../src/benchmark/cohort.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import {
  loadCalibrationSource,
  judgeExecutionProjection,
} from '../src/benchmark/calibration-source.js';
import { runJudgeObservation } from '../src/benchmark/judge-admission.js';
import {
  judgeWorld,
  judgeBuilt,
  removeArtifactDirs,
} from './support/benchmark-judge-admission-fixture.js';
import { combineJudgedGrade } from '@haive/module-benchmarks/judge';
import { buildKit, IDEAL, IDENTITY, SMALL } from './support/benchmark-judged-replay-fixture.js';
import { randomUUID } from 'node:crypto';
import { sourceFixture } from './support/benchmark-calibration-source-fixture.js';
import { reportFixture } from './support/benchmark-report-fixture.js';
import { runtimeFixture, removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  await removeRuntimeTemplate();
  await removeArtifactDirs();
});
describe('calibration reuse wiring controls', () => {
  it('records execution only in fresh judged policy, preserving no-source plan bytes', async () => {
    const s = await runtimeFixture();
    dirs.push(s.vendorDir);
    const built = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    expect(built.experimentInput.policy.judgeExecution).toEqual(
      judgeExecutionProjection(built.plan.runtime!),
    );
    expect(built.plan).not.toHaveProperty('calibrationSource');
    expect(built.planHash).toBe(sha256(canonicalJson(built.plan)));
  });
  it('omits only calibration slots and hashes source ids and digest', async () => {
    const s = await runtimeFixture();
    dirs.push(s.vendorDir);
    const fresh = await buildRuntimePlan(s.pack, s.input, s.runtime, s.vendorDir);
    const f = sourceFixture();
    // Resolver validation is separately exercised below. This seam proves the planner hashes its result.
    f.source.scope = {
      ...f.source.scope,
      packId: s.pack.manifest.packId,
      inputHash: s.pack.manifest.inputHash,
      keyHash: s.pack.manifest.keyHash,
      unitId: fresh.plan.cohort.fixture.unitId,
      qualificationKey: fresh.plan.cohort.judge.calibrationHash!,
      judgePolicyHash: fresh.plan.cohort.judge.policyHash!,
      bindingHash: fresh.plan.cohort.judge.bindingHash!,
    };
    Object.assign(f.source.execution, judgeExecutionProjection(fresh.plan.runtime!));
    const resolve = vi.fn(async () => f.source);
    const reuse = await buildRuntimePlan(
      s.pack,
      s.input,
      s.runtime,
      s.vendorDir,
      undefined,
      undefined,
      resolve,
    );
    expect(resolve).toHaveBeenCalledOnce();
    expect(reuse.plan.judgeSlots).toEqual(
      fresh.plan.judgeSlots!.filter((slot) => slot.kind === 'candidate'),
    );
    expect(reuse.plan.calibrationSource).toEqual(f.source);
    expect(reuse.experimentInput.policy.calibrationSource).toEqual(f.source);
    expect(reuse.planHash).not.toBe(fresh.planHash);
    expect(() => buildPlan(s.pack.manifest, { ...s.input, calibrationSource: f.source })).toThrow(
      expect.objectContaining({ code: 'invalid_plan' }),
    );
    const pinned = await buildRuntimePlan(
      s.pack,
      { ...s.input, calibrationSource: f.source },
      s.runtime,
      s.vendorDir,
    );
    expect(pinned.planHash).toBe(reuse.planHash);
    const checked = await readCohortPlan(
      s.pack,
      {
        plan: reuse.plan,
        planHash: reuse.planHash,
        exportable: isExportable(reuse.plan.cohort),
        calibration: { mode: 'reused' },
      },
      s.vendorDir,
    );
    expect(checked.planHash).toBe(reuse.planHash);
    const tight = structuredClone(s.runtime);
    tight.admission.aggregate.calls = 6;
    tight.admission.judge.calls = 4;
    await expect(buildRuntimePlan(s.pack, s.input, tight, s.vendorDir)).rejects.toMatchObject({
      code: 'invalid_plan',
    });
    const reduced = await buildRuntimePlan(
      s.pack,
      s.input,
      tight,
      s.vendorDir,
      undefined,
      undefined,
      resolve,
    );
    expect(reduced.plan.judgeSlots).toHaveLength(4);
    f.source.evidenceDigest = sha256('changed');
    const changed = await buildRuntimePlan(
      s.pack,
      s.input,
      s.runtime,
      s.vendorDir,
      undefined,
      undefined,
      resolve,
    );
    expect(changed.planHash).not.toBe(reuse.planHash);
    f.source.observationIds[0] = '00000000-0000-4000-8000-000000000001';
    const changedIds = await buildRuntimePlan(
      s.pack,
      s.input,
      s.runtime,
      s.vendorDir,
      undefined,
      undefined,
      resolve,
    );
    expect(changedIds.planHash).not.toBe(changed.planHash);
    f.source.experimentId = '00000000-0000-4000-8000-000000000002';
    const changedExperiment = await buildRuntimePlan(
      s.pack,
      s.input,
      s.runtime,
      s.vendorDir,
      undefined,
      undefined,
      resolve,
    );
    expect(changedExperiment.planHash).not.toBe(changedIds.planHash);
  });
  it('re-reads pinned evidence and refuses tamper or deletion instead of falling back', async () => {
    const f = sourceFixture();
    f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
    const reader = {
      readCalibrationSet: vi.fn(async () => ({
        ok: true as const,
        experiment: f.experiment,
        rows: f.rows,
      })),
    };
    const artifacts = { getBlob: vi.fn() };
    // Failed recorded evidence must refuse before trying an artifact or dispatch port.
    f.rows[0]!.request.artifactRef = 'artifact:changed';
    await expect(
      loadCalibrationSource(reader, { source: f.source, target: f.target, artifacts }),
    ).rejects.toMatchObject({ code: 'evidence_mismatch' });
    expect(artifacts.getBlob).not.toHaveBeenCalled();
    reader.readCalibrationSet.mockResolvedValue({ ok: false, code: 'source_missing' } as never);
    await expect(
      loadCalibrationSource(reader, { source: f.source, target: f.target, artifacts }),
    ).rejects.toMatchObject({ code: 'source_missing' });
  });
  it.each(['missing', 'corrupt'] as const)(
    'refuses %s source blobs even when recorded evidence qualifies',
    async (code) => {
      const f = sourceFixture();
      f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
      const reader = {
        readCalibrationSet: async () => ({
          ok: true as const,
          experiment: f.experiment,
          rows: f.rows,
        }),
      };
      const artifacts = {
        getBlob: async () => {
          if (code === 'missing') throw new ArtifactRefusal('missing');
          return Buffer.from('not the recorded prompt');
        },
      };
      await expect(
        loadCalibrationSource(reader, { source: f.source, target: f.target, artifacts }),
      ).rejects.toMatchObject({ code: 'artifact_' + code });
    },
  );
  it('refuses candidate admission when a reuse policy has no source validator', async () => {
    const w = await judgeWorld(judgeBuilt());
    w.store.policy.calibrationSource = sourceFixture().source;
    expect(await runJudgeObservation(w.deps, w.input())).toMatchObject({
      status: 'refused',
      code: 'calibration_store_unavailable',
    });
    expect(w.store.rows.size).toBe(0);
    expect(w.port.executeCalls).toBe(0);
  });
  it('opens artifacts read-only without creating layout and authenticates bytes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'bench-reuse-ro-'));
    dirs.push(root);
    const reader = await ArtifactStore.openReadOnly(root);
    expect(await readdir(root)).toEqual([]);
    await expect(reader.getBlob('artifact:blob:sha256:' + sha256('absent'))).rejects.toMatchObject({
      code: 'missing',
    });
    expect(await readdir(root)).toEqual([]);
    expect(reader).not.toHaveProperty('putBlob');
    await reader.close();
    const writer = await ArtifactStore.open(root);
    const ref = await writer.putBlob(Buffer.from('original'));
    const ro = await ArtifactStore.openReadOnly(root);
    expect(await ro.getBlob(ref)).toEqual(Buffer.from('original'));
    const hex = sha256('original');
    const file = path.join(root, 'blobs/sha256', hex.slice(0, 2), hex);
    const { chmod } = await import('node:fs/promises');
    await chmod(file, 0o600);
    await writeFile(file, 'changed');
    await expect(ro.getBlob(ref)).rejects.toMatchObject({ code: 'corrupt' });
    await ro.close();
    await writer.close();
  });
  it('re-qualifies source evidence at combination and refuses digest drift or malformed rows', () => {
    const f = sourceFixture();
    f.source.evidenceDigest = calibrationEvidenceDigest(f.rows);
    const kit = buildKit(f.target.pack);
    const runId = randomUUID();
    const observations = kit
      .candidates(runId, IDEAL)
      .map((row) => ({
        ...row,
        packId: f.source.scope.packId,
        inputHash: f.source.scope.inputHash,
        judgePolicyHash: f.source.scope.judgePolicyHash,
      }));
    const input = {
      pending: kit.pending,
      observations,
      calibration: { key: kit.key, unit: kit.unit, rows: f.rows, source: f.source },
      identityEvidence: IDENTITY,
      contestantCli: 'claude',
      expectedTargetRunId: runId,
      judgeOptions: SMALL,
    };
    expect(combineJudgedGrade(input)).toMatchObject({
      ok: true,
      evidence: {
        calibration: {
          sourceExperimentId: f.source.experimentId,
          evidenceDigest: f.source.evidenceDigest,
          observationIds: f.source.observationIds,
        },
      },
    });
    f.source.evidenceDigest = sha256('drift');
    expect(combineJudgedGrade(input)).toMatchObject({ ok: false, code: 'calibration_mismatch' });
    f.rows[0]!.result = {} as never;
    expect(combineJudgedGrade(input)).toMatchObject({ ok: false, code: 'unqualified' });
  });
  it('counts shared source coverage per consumer and once in report totals', () => {
    const f = reportFixture();
    const source = sourceFixture();
    for (const arm of [f.a, f.b]) {
      arm.exp.policy.calibrationSource = source.source;
      arm.exp.policy.cells[0]!.snapshot.unitId = source.target.unitId;
    }
    f.snapshot.observations.push(...source.rows);
    const report = calculateReport({ ...f.spec, retainedPlans: [] }, f.snapshot);
    for (const id of f.spec.arms)
      expect(report.cells.find((c) => c.experimentId === id)!.calibration).toMatchObject({
        sourceExperimentId: source.experiment.id,
        declared: 14,
        observations: 14,
        controls: 7,
      });
    expect(report.calibration.observations).toBe(14);
    expect(report.calibration.observationIds).toHaveLength(14);
  });
});
