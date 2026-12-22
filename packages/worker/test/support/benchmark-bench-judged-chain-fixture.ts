import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, expect, vi } from 'vitest';
import { resultEventSchema } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import { runBenchCommand, type BenchDeps } from '../../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../../src/benchmark/bench-runtime.js';
import { buildRuntimePlan } from '../../src/benchmark/runtime-plan.js';
import * as runtimePlan from '../../src/benchmark/runtime-plan.js';
import { planJudgeCalibration } from '../../src/benchmark/judge-calibration.js';
import type { JudgePort } from '../../src/benchmark/judge-exec.js';
import { type RunRuntime } from '../../src/benchmark/run-runtime.js';
import { publishPack } from '../../src/benchmark/publish-pack.js';
import { SANDBOX_UID } from '../../src/sandbox/sandbox-identity.js';
import type { ObservationPort } from '../../src/benchmark/run.js';
import {
  ACCOUNT,
  FakePort,
  FakeStore,
  okEvidence,
  tempDir,
  removeTempDirs,
} from './benchmark-bench-support.js';
import { Clock, FakeJudgeStore } from './benchmark-judge-admission-fixture.js';
import {
  CONTESTANT,
  cleanOutcome,
  cleanToolUsage,
  execEvidence,
  invocationEvidence,
  isolationFacts,
} from './benchmark-judge-evidence-fixture.js';
import { runtimeFixture, removeRuntimeTemplate } from './benchmark-runtime-plan-fixture.js';

const realBuildRuntimePlan = buildRuntimePlan;
let template: Awaited<ReturnType<typeof runtimeFixture>>;
let built: Awaited<ReturnType<typeof buildRuntimePlan>>;
let source: string;
let calibrationTemplate: Extract<ReturnType<typeof planJudgeCalibration>, { ok: true }>;
export function setupJudgedChain() {
  beforeAll(async () => {
    template = await runtimeFixture();
    built = await buildRuntimePlan(
      template.pack,
      template.input,
      template.runtime,
      template.vendorDir,
    );
    calibrationTemplate = calibrationFixture();
    source = tempDir();
    await publishPack(template.pack, { parent: source, name: 'pack' }, { private: true });
    await writeFile(path.join(source, 'input.json'), canonicalJson(template.input));
    await writeFile(path.join(source, 'runtime.json'), canonicalJson(template.runtime));
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await rm(template.vendorDir, { recursive: true, force: true });
    await removeRuntimeTemplate();
    removeTempDirs();
  });
}

function calibrationFixture() {
  const calibration = planJudgeCalibration({
    pack: template.pack,
    unitId: built.plan.cohort.fixture.unitId,
    profile: built.plan.runtime!.judge.profile,
    eligibility: {
      contestant: { servedModel: CONTESTANT, cli: 'claude-code', observedModels: [CONTESTANT] },
      packAuthorFamily: 'openai',
    },
    map: built.plan.runtime!.judgingPolicy.familyMap,
    judgeOptions: built.plan.runtime!.judgingPolicy.judgeOptions,
    graderOptions: built.plan.runtime!.judgingPolicy.graderOptions,
    corpusOptions: {
      ...built.plan.runtime!.judgingPolicy.corpus,
      judge: built.plan.runtime!.judgingPolicy.judgeOptions,
    },
  });
  if (!calibration.ok) throw new Error(calibration.code);
  return calibration;
}

export async function world(k = 2) {
  const effective = structuredClone(built);
  if (k === 3) {
    effective.plan.slots.push({
      ...effective.plan.slots[0]!,
      id: randomUUID(),
      runIndex: 2,
    });
    effective.planHash = sha256(canonicalJson(effective.plan));
    effective.experimentInput.policy.slots = effective.plan.slots;
    effective.experimentInput.policy.admission!.planHash = effective.planHash;
  }
  const root = tempDir();
  const store = new FakeStore();
  const clock = new Clock();
  const judges = new FakeJudgeStore(clock, effective.experimentInput.policy);
  const create = store.createExperiment.bind(store);
  vi.spyOn(store, 'createExperiment').mockImplementation(async (input) => {
    const exp = await create(input);
    Object.defineProperty(judges, 'experimentId', { value: exp.id, configurable: true });
    return exp;
  });
  const reserve = judges.reserveObservation.bind(judges);
  vi.spyOn(judges, 'reserveObservation').mockImplementation(async (input) => {
    const row = await reserve(input);
    const exp = store.experiments.get(row.experimentId)!;
    Object.assign(judges.rows.get(row.id)!, {
      packId: exp.packId,
      inputHash: exp.inputHash,
      keyHash: exp.keyHash,
      cohortHash: exp.cohortHash,
    });
    return structuredClone(judges.rows.get(row.id)!);
  });
  const calibration = calibrationTemplate;
  const calls: string[] = [];
  let active = 0;
  const send = async <T>(label: string, fn: () => Promise<T>) => {
    expect(active++).toBe(0);
    calls.push(label);
    try {
      return await fn();
    } finally {
      active--;
    }
  };
  vi.spyOn(runtimePlan, 'buildRuntimePlan').mockResolvedValue(structuredClone(effective));
  const port: Omit<FakePort, 'execute'> & Pick<ObservationPort, 'execute'> = new FakePort();
  port.execute = vi.fn<ObservationPort['execute']>(async (req) =>
    send('contestant:' + req.run!.slotId, async () => {
      const evidence = okEvidence();
      evidence.outcome!.modelIdentity = {
        requested: CONTESTANT,
        served: CONTESTANT,
        billed: [],
        source: 'stream-json',
        match: 'exact',
      };
      evidence.outcome!.evidence!.models = [
        { channel: 'served', model: CONTESTANT, source: 'stream-json' },
      ];
      evidence.outcome!.toolUsage = cleanToolUsage();
      evidence.answer = Buffer.from(
        JSON.stringify({
          recommended: EXECUTION_PATHS[0],
          rationale: 'Synthetic candidate rationale.',
          confidence: 'high',
        }),
      );
      return evidence;
    }),
  );
  const release = vi.fn(async () => {});
  const judge: JudgePort = {
    preflight: vi.fn(async () => ({ ok: true as const })),
    prove: vi.fn(async () => ({ ok: true as const, proof: { release } })),
    execute: vi.fn(async (req) =>
      send('judge:' + req.slotId, async () => {
        const row = judges.rows.get(req.observationId)!;
        const entry = calibration.plan.entries.find(
          (e) => e.built.promptSha256 === req.promptSha256,
        );
        const expected: Record<string, 'established' | 'not_established' | 'unclear'> = entry
          ? calibration.plan.evidence.requests.find(
              (r) => r.finalPromptSha256 === req.promptSha256,
            )!.expected
          : {
              'crit-a': 'established',
              'crit-b': 'established',
              'crit-c': 'established',
              'crit-d': 'not_established',
            };
        const rawOutput = canonicalJson({
          verdicts: row.request.permutation.map((p) => ({
            criterionId: p.requestId,
            verdict: expected[p.criterionId],
          })),
        });
        const facts = isolationFacts();
        const id = facts.created.containers[0]!;
        return execEvidence({
          outcome: cleanOutcome({
            rawOutput,
            evidence: invocationEvidence({ cleanup: { status: 'verified-absent', id } }),
          }),
          isolation: { ...facts, delivered: { promptSha256: req.promptSha256 } },
        });
      }),
    ),
  };
  const close = vi.fn(async () => {});
  const judgePort = vi.fn(async () => judge);
  const runtime = {
    ...store.handle(),
    port,
    judges,
    pricing: {},
    judgePort,
    close,
  } as unknown as RunRuntime;
  const deps: BenchDeps = {
    controllerUid: () => SANDBOX_UID,
    openRunRuntime: async () => runtime,
    openStore: async () => ({ ...store.handle(), judges }),
    loadReplay: productionBenchDeps().loadReplay,
  };
  const args = [
    'run',
    '--pack',
    path.join(source, 'pack'),
    '--input',
    path.join(source, 'input.json'),
    '--runtime',
    path.join(source, 'runtime.json'),
    '--vendor-dir',
    template.vendorDir,
    '--registry-dir',
    path.join(root, 'empty'),
    '--artifact-root',
    root,
    '--account-ref',
    ACCOUNT,
    '--approved-plan-hash',
    effective.planHash,
  ];
  const invoke = async (resume?: string) => {
    const lines: Record<string, unknown>[] = [];
    const code = await runBenchCommand([...args, ...(resume ? ['--experiment', resume] : [])], {
      ...deps,
      stdout: (line) => lines.push(JSON.parse(line)),
      stderr: () => {},
    });
    return {
      code,
      lines,
      events: lines.filter((l) => 'schemaVersion' in l).map((l) => resultEventSchema.parse(l)),
    };
  };
  return {
    root,
    args,
    buildRuntimePlan: realBuildRuntimePlan,
    store,
    judges,
    judge,
    judgePort,
    close,
    release,
    calls,
    port,
    deps,
    invoke,
    calibration: calibration.plan,
  };
}
