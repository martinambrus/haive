import { rm } from 'node:fs/promises';
import { afterAll, expect, it } from 'vitest';
import { calculateReport, canonicalReport } from '@haive/module-benchmarks/report';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import { removeRuntimeTemplate, runtimeFixture } from './support/benchmark-runtime-plan-fixture.js';
import { reportFixture } from './support/benchmark-report-fixture.js';

afterAll(async () => {
  await removeRuntimeTemplate();
  removeTempDirs();
});
it('compares real synthetic runtime plans with effort-derived hashes and k=2/k=4 designs', async () => {
  const runtime = await runtimeFixture();
  try {
    const f = reportFixture();
    const dir = tempDir();
    await publishPack(runtime.pack, { parent: dir, name: 'pack' }, { private: true });
    f.spec.retainedPlans = [];
    for (const [arm, effort, k] of [
      [f.a, 'low', 2],
      [f.b, 'high', 2],
      [f.pilot, 'medium', 4],
    ] as const) {
      const document = structuredClone(runtime.runtime);
      document.contestant.effortLevel = effort;
      document.contestant.provider.effortLevel = effort;
      document.contestant.transportPolicy.effort = effort;
      document.admission.aggregate = { calls: 30, tokens: 100000, usd: 100 };
      document.admission.judge = { calls: 26, tokens: 10000, usd: 50 };
      const built = await buildRuntimePlan(
        runtime.pack,
        { ...runtime.input, k, effort },
        document,
        runtime.vendorDir,
      );
      Object.assign(arm.exp, built.experimentInput, { cohortHash: built.plan.cohortHash });
      for (const r of f.snapshot.runs.filter((r) => r.experimentId === arm.exp.id)) {
        r.slotId = built.plan.slots[r.runIndex]!.id;
        r.phase = built.plan.slots[r.runIndex]!.phase;
        r.snapshot = built.plan.cells[0]!.snapshot;
        r.cohortHash = built.plan.cohortHash;
        r.packId = arm.exp.packId;
        r.inputHash = arm.exp.inputHash;
        r.keyHash = arm.exp.keyHash;
        r.result!.servedModel = document.contestant.servedModel;
        f.snapshot.grades.find((g) => g.runId === r.id)!.keyHash = arm.exp.keyHash;
      }
      const runtimeFile = path.join(dir, 'runtime.json');
      await writeFile(runtimeFile, JSON.stringify(document));
      const output: string[] = [];
      expect(
        await runBenchCommand(
          [
            'composition',
            '--pack',
            path.join(dir, 'pack'),
            '--runtime',
            runtimeFile,
            '--vendor-dir',
            runtime.vendorDir,
          ],
          { stdout: (line) => output.push(line) },
        ),
      ).toBe(0);
      expect(output).toHaveLength(1);
      const { composition, compositionHash } = JSON.parse(output[0]!);
      expect(compositionHash).toBe(sha256(canonicalJson(composition)));
      expect(compositionHash).toBe(built.plan.cohort.compositionHash);
      expect(Object.keys(composition).sort()).toEqual(['runtime', 'schemaVersion', 'verifier']);
      expect(Object.keys(composition.verifier).sort()).toEqual([
        'image',
        'planSha256',
        'vendorTreeHash',
        'verifierHash',
      ]);
      expect(composition.runtime).toEqual(built.plan.runtime);
      f.spec.retainedPlans.push({
        experimentId: arm.exp.id,
        plan: JSON.parse(JSON.stringify(built.plan)),
        composition,
      });
    }
    const report = calculateReport(f.spec, f.snapshot);
    expect(report.comparisons[0]!.reasons).toEqual([]);
    expect(report.pilot.status).toBe('available');
    expect(report.comparisons[0]!.interval).not.toBeNull();
    expect(new Set(report.cells.map((c) => c.cohortHash)).size).toBe(3);
    expect(canonicalReport(report)).not.toContain(runtime.runtime.judge.profile.credentialRef);
  } finally {
    await rm(runtime.vendorDir, { recursive: true, force: true });
  }
});
