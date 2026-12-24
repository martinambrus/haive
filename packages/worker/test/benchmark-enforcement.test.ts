import { writeFileSync } from 'node:fs';
import * as graders from '@haive/module-benchmarks/graders';
import * as enforcement from '../src/benchmark/cohort-enforcement.js';
import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { ArtifactStore } from '../src/benchmark/artifacts.js';
import * as inventory from '../src/benchmark/cohort-inventory.js';
import * as stamps from '../src/build-stamp.js';
import * as inputs from '../src/benchmark/manifest-inputs.js';
import { admitPlan, measureForPlan } from '../src/benchmark/cohort-enforcement.js';
import { openRunRuntime, type RunRuntimeDeps } from '../src/benchmark/run-runtime.js';
import * as runtimePlanning from '../src/benchmark/runtime-plan.js';
import { measureCohort } from '../src/benchmark/cohort-measurement.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { cohortFixture, BUILD } from './support/benchmark-cohort-fixture.js';
import { removeRuntimeTemplate } from './support/benchmark-runtime-plan-fixture.js';
let s: Awaited<ReturnType<typeof cohortFixture>>;
let approvedInput: any;
let approvedRuntime: any;
const output: string[] = [];
const paid = vi.fn(async () => {
  throw new Error('paid capability reached');
});
const deps: BenchDeps = { stdout: (l) => output.push(l), openStore: paid, openRunRuntime: paid };
beforeAll(async () => {
  s = await cohortFixture();
  const resolve = () =>
    Promise.resolve({
      executionMode: 'source' as const,
      ...Object.fromEntries(
        ['worker', 'libraries', 'module'].map((role) => [
          role,
          [{ anchor: s.root, rel: role, logical: role }],
        ]),
      ),
    }) as ReturnType<typeof inventory.resolveInstallation>;
  vi.spyOn(inventory, 'resolveInstallation').mockImplementation(resolve);
  vi.spyOn(stamps, 'computeBuildStamp').mockResolvedValue(BUILD);
  const source = inputs.inspectSources;
  vi.spyOn(inputs, 'inspectSources').mockImplementation((_root, names) => source(s.root, names));
  const read = inventory.readInstallationFile;
  vi.spyOn(inventory, 'readInstallationFile').mockImplementation((anchor, rel, max) =>
    read(anchor === inventory.INSTALLATION_ROOT ? s.root : anchor, rel, max),
  );
  const m = await measureCohort(s.pack, 'triage-a', s.runtime, s.vendorDir);
  approvedInput = { ...s.input, cohort: m.cohort };
  approvedRuntime = structuredClone(s.runtime);
  Object.assign(approvedRuntime.judge.profile, m.runtimePins.judge);
  await publishPack(s.pack, { parent: s.root, name: 'pack' }, { private: true });
});
afterAll(async () => {
  vi.restoreAllMocks();
  await s?.release();
  await removeRuntimeTemplate();
});
async function invoke(
  command: string,
  input = approvedInput,
  runtime = approvedRuntime,
  resume = false,
  approval = sha256('wrong approval cannot bypass measurement'),
) {
  output.length = 0;
  paid.mockClear();
  await writeFile(path.join(s.root, 'input.json'), canonicalJson(input));
  await writeFile(path.join(s.root, 'runtime.json'), canonicalJson(runtime));
  const args = [
    command,
    '--pack',
    path.join(s.root, 'pack'),
    '--input',
    path.join(s.root, 'input.json'),
    '--runtime',
    path.join(s.root, 'runtime.json'),
    '--vendor-dir',
    s.vendorDir,
  ];
  if (command === 'run')
    args.push(
      '--approved-plan-hash',
      approval,
      '--account-ref',
      'acct-1',
      '--artifact-root',
      path.join(s.root, 'untouched'),
    );
  if (resume) args.push('--experiment', '00000000-0000-4000-8000-000000000001');
  const artifacts = vi.spyOn(ArtifactStore, 'open');
  const code = await runBenchCommand(args, deps);
  expect(paid).not.toHaveBeenCalled();
  expect(artifacts).not.toHaveBeenCalled();
  artifacts.mockRestore();
  await expect(access(path.join(s.root, 'untouched'))).rejects.toBeDefined();
  return { code, lines: output.map((l) => JSON.parse(l)) };
}
const fields = [
  'producer.build',
  'producer.sourceHash',
  'producer.dependencyHash',
  'producer.libraryHash',
  'producer.moduleHash',
  'producer.adapterHash',
  'portable.treeHash',
  'portable.readSetHash',
  'portable.stateHash',
  'portable.sourcePromptHash',
  'portable.finalPromptHash',
  'frozen.configHash',
  'frozen.rulesHash',
  'frozen.approvalsHash',
  'frozen.personasHash',
  'frozen.instructionScanHash',
  'implementation.applyHash',
  'implementation.parserHash',
  'implementation.graderHash',
  'transport.acceptanceHash',
  'process.node',
  'process.platform',
  'process.arch',
];
// One test per field and command: all 46 in one test overran its limit on loaded full runs.
it.each(['dry-plan', 'run'].flatMap((command) => fields.map((field) => [command, field])))(
  '%s compares %s and prints only whitelisted paths before any side effect',
  async (command, field) => {
    const input = structuredClone(approvedInput);
    const [group, key] = field.split('.') as [string, string];
    input.cohort[group][key] =
      key === 'build' ? 'unmeasured' : group === 'process' ? 'wrong' : sha256('wrong');
    const r = await invoke(command, input);
    expect(r, field).toEqual({
      code: 3,
      lines: [{ result: 'refused', code: 'cohort_measurement_mismatch', paths: [field] }],
    });
  },
);
it.each(['dry-plan', 'run'])(
  '%s compares judge build before calibration planning',
  async (command) => {
    const runtime = structuredClone(approvedRuntime);
    runtime.judge.profile.build = 'unmeasured-private-build';
    expect(await invoke(command, approvedInput, runtime)).toEqual({
      code: 3,
      lines: [
        {
          result: 'refused',
          code: 'cohort_measurement_mismatch',
          paths: ['runtime.judge.profile.build'],
        },
      ],
    });
  },
);
it('resumed run refuses before stores, artifacts, experiment, reservation, lease or send and ignores BenchDeps.cohort', async () => {
  const input = structuredClone(approvedInput);
  input.cohort.producer.libraryHash = sha256('wrong');
  deps.cohort = { inventory: paid, buildStamp: paid };
  expect((await invoke('run', input, approvedRuntime, true)).lines).toEqual([
    { result: 'refused', code: 'cohort_measurement_mismatch', paths: ['producer.libraryHash'] },
  ]);
  delete deps.cohort;
});
it('matching dry-plan prints an approval hash; dirty builds have no approval hash', async () => {
  const r = await invoke('dry-plan');
  expect(r.code).toBe(0);
  expect(r.lines[0].planHash).toMatch(/^[a-f0-9]{64}$/);
  const dirty = 'tree:' + 'd'.repeat(40);
  vi.mocked(stamps.computeBuildStamp).mockResolvedValue(dirty);
  const input = structuredClone(approvedInput);
  input.cohort.producer.build = dirty;
  const runtime = structuredClone(approvedRuntime);
  runtime.judge.profile.build = dirty;
  const diagnostic = await invoke('dry-plan', input, runtime);
  expect(diagnostic.code).toBe(0);
  expect(diagnostic.lines[0]).toMatchObject({ attested: false, code: 'build_unattested' });
  expect(diagnostic.lines[0]).not.toHaveProperty('planHash');
  expect((await invoke('run', input, runtime)).lines).toEqual([
    { result: 'refused', code: 'build_unattested' },
  ]);
  vi.mocked(stamps.computeBuildStamp).mockResolvedValue(BUILD);
});
it('refuses an inventory changed after measurement and before admission without opening artifacts', async () => {
  const plan = await runtimePlanning.buildRuntimePlan(
    s.pack,
    approvedInput,
    approvedRuntime,
    s.vendorDir,
  );
  const build = runtimePlanning.buildRuntimePlan;
  const spy = vi.spyOn(runtimePlanning, 'buildRuntimePlan').mockImplementation(async (...args) => {
    const result = await build(...args);
    await writeFile(
      path.join(s.root, 'worker/runtime.js'),
      'changed between measurement and admission',
    );
    return result;
  });
  try {
    expect(
      (await invoke('run', approvedInput, approvedRuntime, false, plan.planHash)).lines,
    ).toEqual([{ result: 'refused', code: 'cohort_measurement_changed' }]);
  } finally {
    spy.mockRestore();
    await writeFile(path.join(s.root, 'worker/runtime.js'), 'worker runtime');
  }
});
it.each(['contestant', 'judge'] as const)(
  'the %s preflight rechecks the installation before credentials, inner preflight, reservations, leases or sends',
  async (role) => {
    const m = await measureForPlan(s.pack, 'triage-a', approvedRuntime, s.vendorDir, true);
    const built = await runtimePlanning.buildRuntimePlan(
      s.pack,
      approvedInput,
      approvedRuntime,
      s.vendorDir,
    );
    const admission = admitPlan(m, built.plan, built.planHash);
    const broker = { check: vi.fn(async () => undefined as never), acquire: paid, finish: paid };
    const inner = { preflight: vi.fn(async () => ({ ok: true as const })), execute: paid };
    const close = vi.fn(async () => {});
    const runtimeDeps: RunRuntimeDeps = {
      openPricing: async () => ({ db: {} as never, close }),
      openStore: async () => ({
        store: {} as never,
        judges: {} as never,
        getAdmissionLedger: async () => [],
        close,
      }),
      selectDocker: async () => async (args) => ({
        exitCode: 0,
        stdout: args.find((a) => a.startsWith('sha256:')) ?? '',
        stderr: '',
        timedOut: false,
      }),
      checkArtifactRoot: async () => {},
      broker,
      contestant: async () => inner,
      judge: () => inner,
      pricing: {
        loadFeedGate: async () => ({ autoUpdateEnabled: false, preferredFeed: null }),
        loadLivePrices: async (_db, provider, modelKey) => [
          {
            id: 'fake',
            provider: provider as never,
            modelKey,
            source: 'manual',
            effectiveFrom: new Date(0),
            rates: {
              inputRate: 0.00001,
              outputRate: 0.00001,
              cacheReadRate: 0.00001,
              cacheWriteRate: 0.00001,
              cacheWrite1hRate: 0.00001,
            },
          },
        ],
      },
    };
    vi.stubEnv('HAIVE_INSTALL_ID', 'live_test');
    const opened = await openRunRuntime(
      {
        plan: built.plan,
        planHash: built.planHash,
        admission,
        artifacts: {
          root: '/synthetic/artifacts',
          packLocation: () => ({ anchor: '/', rel: 'pack' }),
        },
        registryDir: '/synthetic/registry',
        vendorDir: s.vendorDir,
      },
      runtimeDeps,
    );
    const judge = await opened.judgePort('00000000-0000-4000-8000-000000000001');
    const checked = broker.check.mock.calls.length;
    paid.mockClear();
    try {
      await writeFile(path.join(s.root, 'worker/runtime.js'), 'changed before execution');
      const result =
        role === 'contestant'
          ? await opened.port.preflight({
              accountRef: built.plan.providerRef,
              experiment: { cohort: built.plan.cohort },
            } as never)
          : await judge.preflight({
              profile: built.plan.runtime!.judge.profile,
              observationId: null,
              repeatIndex: 0,
            });
      expect(result).toEqual({ ok: false, code: 'cohort_measurement_changed' });
      expect(broker.check).toHaveBeenCalledTimes(checked);
      expect(inner.preflight).not.toHaveBeenCalled();
      expect(paid).not.toHaveBeenCalled();
    } finally {
      await opened.close();
      await writeFile(path.join(s.root, 'worker/runtime.js'), 'worker runtime');
      vi.unstubAllEnvs();
    }
  },
);
it('a forged caller admission receipt cannot open the runtime', async () => {
  const built = await runtimePlanning.buildRuntimePlan(
    s.pack,
    approvedInput,
    approvedRuntime,
    s.vendorDir,
  );
  paid.mockClear();
  await expect(
    openRunRuntime(
      {
        plan: built.plan,
        planHash: built.planHash,
        admission: {
          process: built.plan.cohort.process,
          inventory: {
            executionMode: 'source',
            worker: 'a'.repeat(64),
            libraries: 'b'.repeat(64),
            module: 'c'.repeat(64),
          },
        },
        artifacts: {
          root: '/synthetic/artifacts',
          packLocation: () => ({ anchor: '/', rel: 'pack' }),
        },
        registryDir: '/synthetic/registry',
        vendorDir: s.vendorDir,
      },
      { openPricing: paid },
    ),
  ).rejects.toMatchObject({ code: 'cohort_measurement_unavailable' });
  expect(paid).not.toHaveBeenCalled();
});

const derivedFields = [
  'images.agent',
  'images.verifier',
  'images.retrieval',
  'compositionHash',
  'retrieval.snapshotHash',
  'retrieval.chunkerHash',
  'retrieval.indexHash',
  'retrieval.textConfig',
  'implementation.verifierHash',
  'implementation.limitsHash',
  'transport.toolPolicyHash',
  'transport.egressHash',
  'judge.policyHash',
  'judge.calibrationHash',
  'judge.familyMapHash',
  'judge.bindingHash',
  'runtime.judge.profile.configSha256',
  'runtime.judge.profile.egressHash',
];
it.each(['dry-plan', 'run'])(
  '%s checks every derived measured field before hashing or stores',
  async (command) => {
    const build = runtimePlanning.buildRuntimePlan;
    for (const field of derivedFields) {
      let differing = [field];
      const spy = vi.spyOn(runtimePlanning, 'buildRuntimePlan').mockImplementation((...args) => {
        const verify = args[5]!;
        args[5] = (effective) => {
          const changed = structuredClone(effective);
          const names = field.split('.');
          let parent: any = field.startsWith('runtime.') ? changed.runtime : changed.cohort;
          if (names[0] === 'runtime') names.shift();
          for (const name of names.slice(0, -1)) parent = parent[name];
          const key = names.at(-1)!;
          if (field.startsWith('retrieval.')) {
            // All four retrieval pins must be present together in a valid cohort.
            Object.assign(changed.cohort.retrieval, {
              snapshotHash: sha256('wrong'),
              chunkerHash: sha256('wrong'),
              indexHash: sha256('wrong'),
              textConfig: 'wrong',
            });
            differing = Object.keys(changed.cohort.retrieval)
              .map((k) => `retrieval.${k}`)
              .sort();
          } else
            parent[key] = field.startsWith('images.')
              ? `sha256:${sha256('wrong')}`
              : sha256('wrong');
          verify(changed);
        };
        return build(...args);
      });
      try {
        expect(await invoke(command), field).toEqual({
          code: 3,
          lines: [{ result: 'refused', code: 'cohort_measurement_mismatch', paths: differing }],
        });
      } finally {
        spy.mockRestore();
      }
    }
  },
  20000,
);
it('the second admission gate catches drift after the first gate, immediately before artifacts open', async () => {
  const built = await runtimePlanning.buildRuntimePlan(
    s.pack,
    approvedInput,
    approvedRuntime,
    s.vendorDir,
  );
  const admission = vi.spyOn(enforcement, 'verifyAdmission');
  const grader = vi.spyOn(graders, 'checkPackGraderReadiness').mockImplementation(() => {
    writeFileSync(path.join(s.root, 'worker/runtime.js'), 'changed after the first admission');
    return { graderReady: true } as never;
  });
  deps.port = {} as never;
  try {
    expect(
      (await invoke('run', approvedInput, approvedRuntime, false, built.planHash)).lines,
    ).toEqual([{ result: 'refused', code: 'cohort_measurement_changed' }]);
    expect(admission).toHaveBeenCalledTimes(2);
    expect(grader).toHaveBeenCalledOnce();
  } finally {
    admission.mockRestore();
    grader.mockRestore();
    delete deps.port;
    await writeFile(path.join(s.root, 'worker/runtime.js'), 'worker runtime');
  }
});
