import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runBenchCommand } from '../src/benchmark/bench-commands.js';
import { recoverExperimentResources } from '../src/benchmark/observation-recovery.js';
import { observationIdentity } from '../src/benchmark/observation-identity.js';
import { scratchName } from '../src/benchmark/observation-scope.js';
import { RunJournal } from '../src/benchmark/run-journal.js';
import { runtimeProbeFile } from '../src/benchmark/runtime-probe-journal.js';
import { FakeEgressDocker } from './support/benchmark-egress-fake-docker.js';
import {
  FakeStore,
  makePack,
  makeInput,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';

afterEach(removeTempDirs);
it('T871-D6 CLI recover sweeps an old probe of another experiment in the artifact root', async () => {
  const root = tempDir('bench-cli-probe-');
  const store = new FakeStore();
  const pack = makePack();
  const plan = buildPlan(pack.manifest, makeInput(pack));
  await store.insertPack(pack, 'artifact:synthetic');
  const experiment = await store.createExperiment(plan.experimentInput);
  await new RunJournal(root).markExperiment(experiment.id);
  const probe = {
    experimentId: randomUUID(),
    observationId: randomUUID(),
    startedAt: new Date(0).toISOString(),
  };
  const identity = observationIdentity(
    { experiment: probe.experimentId, observation: probe.observationId },
    'live_test',
  );
  const scratch = path.join(root, scratchName(identity));
  mkdirSync(scratch, { mode: 0o700 });
  writeFileSync(path.join(scratch, 'journal.json'), '[]');
  const index = path.join(root, runtimeProbeFile(probe.observationId));
  writeFileSync(index, JSON.stringify(probe));
  const docker = new FakeEgressDocker();
  const lines: unknown[] = [];
  expect(
    await runBenchCommand(['recover', '--experiment', experiment.id, '--artifact-root', root], {
      openStore: async () => store.handle(),
      recoverResources: (request) =>
        recoverExperimentResources({ ...request, docker: docker.port, liveInstallId: 'live_test' }),
      stdout: (line) => lines.push(JSON.parse(line)),
    }),
  ).toBe(0);
  expect(lines).toEqual([
    expect.objectContaining({ result: 'recovered' }),
    expect.objectContaining({ result: 'resources', complete: true, checked: 1, recovered: 1 }),
  ]);
  expect(existsSync(index)).toBe(false);
  expect(existsSync(scratch)).toBe(false);
  expect(docker.calls).toEqual([]);
});
