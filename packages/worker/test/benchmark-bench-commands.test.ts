import { enforcementFake, legacyRuntimeArgs } from './support/benchmark-enforcement-fake.js';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { resultEventSchema, type Grade } from '@haive/module-benchmarks/contracts';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import * as packCodec from '@haive/module-benchmarks/pack-codec';
import { ArtifactRefusal, ArtifactStore } from '../src/benchmark/artifacts.js';
import { buildVerifierEvidence } from '../src/benchmark/verifier-evidence.js';
import { BENCH_COMMANDS } from '../src/benchmark/bench-names.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { main } from '../src/benchmark/cli.js';
import { removeRuntimeTemplate, runtimeFixture } from './support/benchmark-runtime-plan-fixture.js';
import { rm } from 'node:fs/promises';
import { publishPack } from '../src/benchmark/publish-pack.js';
import {
  ACCOUNT,
  FakePort,
  FakeStore,
  makeInput,
  makePack,
  okEvidence,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';

// The synthetic pack's grading key never passes the grader gate; a test that exercises the gate
// itself asks for the real check, every other test runs past it.
const gate = vi.hoisted(() => ({ real: false }));
vi.mock('@haive/module-benchmarks/graders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/module-benchmarks/graders')>();
  return {
    ...actual,
    checkPackGraderReadiness: (...args: Parameters<typeof actual.checkPackGraderReadiness>) =>
      gate.real ? actual.checkPackGraderReadiness(...args) : { graderReady: true },
  };
});
beforeEach(() => {
  gate.real = false;
});
afterEach(removeTempDirs);
afterAll(removeRuntimeTemplate);

type Line = Record<string, unknown>;
async function bench(argv: string[], deps: BenchDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const openRunRuntime = vi.fn();
  const code = await runBenchCommand(argv, {
    ...deps,
    openRunRuntime: argv[0] === 'run' && !deps.openRunRuntime ? undefined : openRunRuntime,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  expect(openRunRuntime).not.toHaveBeenCalled();
  return { code, out, err, lines: out.map((l) => JSON.parse(l) as Line) };
}

async function setup(
  inputOver: Record<string, unknown> = {},
  packMutate?: Parameters<typeof makePack>[0],
) {
  const pack = makePack(packMutate);
  const dir = tempDir();
  await publishPack(pack, { parent: dir, name: 'pack' }, { private: true });
  const runtimeArgs = legacyRuntimeArgs(dir);
  const input = makeInput(pack, inputOver);
  writeFileSync(path.join(dir, 'input.json'), JSON.stringify(input));
  let planHash = sha256('unplannable');
  try {
    planHash = buildPlan(pack.manifest, input).planHash;
  } catch {
    // a refused plan has no hash; the command must refuse it before comparing
  }
  return {
    pack,
    dir,
    planHash,
    root: tempDir('haive-bench-root-'),
    args: (extra: string[] = []) => [
      '--pack',
      path.join(dir, 'pack'),
      '--input',
      path.join(dir, 'input.json'),
      ...runtimeArgs,
      ...extra,
    ],
  };
}
const runArgs = (s: Awaited<ReturnType<typeof setup>>, extra: string[] = [], hash = s.planHash) => [
  'run',
  ...s.args(),
  '--approved-plan-hash',
  hash,
  '--account-ref',
  ACCOUNT,
  '--artifact-root',
  s.root,
  ...extra,
];

describe('usage strictness', () => {
  it('T871-fix-3 warns that a second signal exits without cleanup and needs recovery', async () => {
    const result = await bench(['run'], {});
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain(
      'a second signal exits 130 without cleanup; a send in flight then needs bench recover',
    );
  });

  it.each(['dry-plan', 'run'])(
    '%s advertises required runtime and vendor arguments',
    async (command) => {
      const result = await bench([command], {});
      expect(result.code).toBe(2);
      expect(result.err.join('\n')).toContain('--runtime <abs file> --vendor-dir <abs dir>');
      expect(result.err.join('\n')).not.toContain('[--runtime');
    },
  );

  it('advertises the supported serial concurrency', async () => {
    const result = await bench(['run'], {});
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('[--concurrency 1]');
    expect(result.err.join('\n')).not.toContain('--concurrency <n>');
  });

  const cases: string[][] = [
    ['validate'],
    ['validate', '--pack'],
    ['validate', '--pack', '--pack'],
    ['validate', '--pack', 'p', '--pack', 'q'],
    ['validate', '--pack', 'p', '--unknown', 'x'],
    ['validate', '--pack=p'],
    ['dry-plan', '--pack', 'p'],
    ...['dry-plan', 'run'].flatMap((command) => {
      const base = [
        command,
        '--pack',
        '/p',
        '--input',
        '/i',
        ...(command === 'run'
          ? ['--approved-plan-hash', 'h', '--account-ref', 'a', '--artifact-root', '/artifacts']
          : []),
      ];
      return [
        [...base, '--runtime', '/runtime'],
        [...base, '--vendor-dir', '/vendor'],
        [...base, '--runtime', 'relative', '--vendor-dir', '/vendor'],
        [...base, '--runtime', '/runtime', '--vendor-dir', 'relative'],
      ];
    }),
    ['run', '--pack', 'p', '--input', 'i'],
    ['run', '--pack', 'p', '--input', 'i', '--approved-plan-hash', 'h', '--account-ref', 'a'],
    ['status'],
    ['status', '--experiment', 'not-a-uuid'],
    ['recover', '--experiment', crypto.randomUUID()],
    [
      'recover',
      '--experiment',
      crypto.randomUUID(),
      '--artifact-root',
      '/x',
      '--cancel',
      '--cancel',
    ],
    ['replay', '--run', crypto.randomUUID(), '--grader-version', 'g'],
    ['credential'],
    ['credential', 'list'],
    ['credential', 'register', '--ref', 'cred_abcdef12', '--transport', 'gemini'],
    [
      'recover',
      '--experiment',
      crypto.randomUUID(),
      '--artifact-root',
      '/x',
      '--registry-dir',
      '/y',
    ],
    [
      'replay',
      '--run',
      crypto.randomUUID(),
      '--grader-version',
      'g',
      '--artifact-root',
      '/x',
      '--key-hash',
      'zz',
    ],
    ...[['weird'], [], ['refuse', '--plan-drift', 'refuse'], ['regrade', '--plan-drift']].map(
      (tail) => [
        'replay',
        '--run',
        crypto.randomUUID(),
        '--grader-version',
        'g',
        '--artifact-root',
        '/x',
        '--plan-drift',
        ...tail,
      ],
    ),
  ];
  it('exits 2 with only usage lines and touches nothing', async () => {
    const openStore = vi.fn();
    for (const argv of cases) {
      const cmd = argv[0]!;
      const r = await bench([cmd, ...argv.slice(1)], { openStore });
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err.length).toBeGreaterThan(0);
      expect(r.err.every((l) => l.startsWith('usage:'))).toBe(true);
    }
    expect(openStore).not.toHaveBeenCalled();
  });

  it('rejects bad phase and concurrency values', async () => {
    const s = await setup();
    for (const extra of [
      ['--phase', 'weird'],
      ['--concurrency', '0'],
      ['--concurrency', 'x'],
    ]) {
      const r = await bench(runArgs(s, extra), { port: new FakePort() });
      expect(r.code).toBe(2);
      expect(r.err.every((l) => l.startsWith('usage:'))).toBe(true);
    }
  });

  it('is reached through the existing cli main for bench commands only', async () => {
    const err: string[] = [];
    const code = await main(['validate'], {
      derivations: {} as never,
      bench: { stderr: (l) => err.push(l) },
    });
    expect(code).toBe(2);
    expect(err).toEqual(['usage: bench validate --pack <dir>']);
    const capture: string[] = [];
    expect(await main([], { derivations: {} as never, stderr: (l) => capture.push(l) })).toBe(2);
    expect(capture[0]!.startsWith('usage: bench capture')).toBe(true);
  });
});

describe('validate', () => {
  it('refuses a synthetic pack whose grading key is not ready, with no DB', async () => {
    gate.real = true;
    const s = await setup();
    const openStore = vi.fn();
    const r = await bench(['validate', '--pack', path.join(s.dir, 'pack')], { openStore });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'grader_not_ready' }]);
    expect(openStore).not.toHaveBeenCalled();
  });

  it('refuses an uncaptured pack and an unreadable one', async () => {
    const s = await setup({}, (m) => void (m.inputs.fixtures[0]!.stepSourceHash = '0'.repeat(64)));
    const r = await bench(['validate', '--pack', path.join(s.dir, 'pack')], {});
    expect(r.code).toBe(3);
    expect(r.lines[0]).toMatchObject({ result: 'refused', code: 'capture_not_ready' });
    const missing = await bench(['validate', '--pack', path.join(s.dir, 'nope')], {});
    expect(missing.lines).toEqual([{ result: 'refused', code: 'pack_unreadable' }]);
    expect(missing.code).toBe(3);
  });
});

describe('dry-plan', () => {
  it('production rejects a runtime-less dry-plan with usage before opening a store', async () => {
    const s = await setup();
    const openStore = vi.fn();
    enforcementFake.real = true;
    try {
      const args = s.args();
      args.splice(args.indexOf('--runtime'), 4);
      const result = await bench(['dry-plan', ...args], { openStore });
      expect(result.code).toBe(2);
      expect(result.lines).toEqual([]);
      expect(result.err[0]).toMatch(/^usage: bench dry-plan /);
      expect(openStore).not.toHaveBeenCalled();
    } finally {
      enforcementFake.real = false;
    }
  });

  it('changes the hash with the input and reports local-only cohorts', async () => {
    const s = await setup();
    const t = await setup({ k: 4 });
    const base = (await bench(['dry-plan', ...s.args()], {})).lines[0]!;
    const other = (await bench(['dry-plan', ...t.args()], {})).lines[0]!;
    expect(other.planHash).not.toBe(base.planHash);
    const pack = makePack();
    const local = await setup({
      cohort: {
        ...(makeInput(pack).cohort as object),
        producer: {
          ...(makeInput(pack).cohort as { producer: object }).producer,
          build: 'tree:abc',
        },
      },
    });
    expect((await bench(['dry-plan', ...local.args()], {})).lines[0]!.exportable).toBe(false);
  });

  it('refuses unbounded and envelope-less caps with stable codes', async () => {
    const pack = makePack();
    const admission = {
      aggregate: { calls: 8, tokens: null, usd: null },
      judge: { calls: 0, tokens: null, usd: null },
      contestantEnvelope: { tokens: null, usd: null },
    };
    const open = await setup({ admission });
    expect((await bench(['dry-plan', ...open.args()], {})).lines).toEqual([
      { result: 'refused', code: 'unbounded_unacknowledged' },
    ]);
    const finite = await setup({
      admission: { ...makeInput(pack).admission, contestantEnvelope: { tokens: null, usd: null } },
    });
    const r = await bench(['dry-plan', ...finite.args()], {});
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'envelope_required' }]);
  });
});

describe('run', () => {
  it('refuses before any store, registration or call', async () => {
    const s = await setup();
    const openStore = vi.fn();
    const port = new FakePort();
    const cases: [string[], string][] = [
      [runArgs(s, [], sha256('wrong')), 'plan_not_approved'],
      [runArgs(s, [], 'not-a-hash'), 'plan_not_approved'],
      [[...runArgs(s)].map((a) => (a === ACCOUNT ? 'other-acct' : a)), 'account_ref_mismatch'],
      [[...runArgs(s)].map((a) => (a === s.root ? '' : a)), 'unsafe_root'],
      [[...runArgs(s)].map((a) => (a === s.root ? 'relative/root' : a)), 'unsafe_root'],
    ];
    for (const [argv, code] of cases) {
      const r = await bench(argv, { openStore, port });
      expect(r.code, code).toBe(3);
      expect(r.lines, code).toEqual([{ result: 'refused', code }]);
    }
    expect(openStore).not.toHaveBeenCalled();
    expect(port.preflightCalls + port.executeCalls).toBe(0);
    expect(readdirSync(s.root)).toEqual([]);
  });

  it('refuses unbounded caps, envelope-less caps and an uncaptured pack', async () => {
    const pack = makePack();
    const openStore = vi.fn();
    const port = new FakePort();
    const unbounded = await setup({
      admission: {
        aggregate: { calls: 8, tokens: null, usd: 10 },
        judge: { calls: 0, tokens: 0, usd: 0 },
        contestantEnvelope: { tokens: null, usd: 1 },
      },
    });
    const noEnvelope = await setup({
      admission: { ...makeInput(pack).admission, contestantEnvelope: { tokens: 5000, usd: null } },
    });
    const uncaptured = await setup(
      {},
      (m) => void (m.inputs.fixtures[1]!.stepSourceHash = '0'.repeat(64)),
    );
    for (const [s, code] of [
      [unbounded, 'unbounded_unacknowledged'],
      [noEnvelope, 'envelope_required'],
      [uncaptured, 'capture_not_ready'],
    ] as const) {
      const r = await bench(runArgs(s), { openStore, port });
      expect(r.code, code).toBe(3);
      expect(r.lines, code).toEqual([{ result: 'refused', code }]);
    }
    expect(openStore).not.toHaveBeenCalled();
  });

  it('refuses a pack that fails only the grader gate before any store, registration or experiment', async () => {
    gate.real = true;
    const s = await setup();
    const openStore = vi.fn();
    const port = new FakePort();
    const r = await bench(runArgs(s), { openStore, port });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'grader_not_ready' }]);
    expect(openStore).not.toHaveBeenCalled();
    expect(readdirSync(s.root)).toEqual([]);
  });

  it('refuses a resume under a root that never served a dispatched, unfinalized run, and writes nothing there', async () => {
    const s = await setup({ k: 4 });
    const store = new FakeStore();
    const port = new FakePort();
    const deps: BenchDeps = { openStore: async () => store.handle(), port };
    const first = await bench(runArgs(s), deps);
    const id = first.lines[0]!.experimentId as string;
    const extra = store.experiments.get(id)!.policy.slots.find((x) => x.phase === 'extra')!;
    const dispatched = await store.reserveRun(id, extra.id);
    await store.markRunDispatched(dispatched.id);
    const other = { ...s, root: tempDir('haive-bench-root-') };
    const wrong = await bench(runArgs(other, ['--experiment', id]), deps);
    expect(wrong.code).toBe(3);
    expect(wrong.lines).toEqual([{ result: 'refused', code: 'root_mismatch' }]);
    // opening the root lays out its directories; no marker and no pack may follow
    expect(readdirSync(other.root)).not.toContain('experiments');
    expect(readdirSync(path.join(other.root, 'packs'))).toEqual([]);
    const same = await bench(runArgs(s, ['--experiment', id]), deps);
    expect(same.code).toBe(0);
  });

  it('resumes under a new root when every run is finalized or undispatched', async () => {
    const s = await setup({ k: 4 });
    const store = new FakeStore();
    const deps: BenchDeps = { openStore: async () => store.handle(), port: new FakePort() };
    const first = await bench(runArgs(s), deps);
    const id = first.lines[0]!.experimentId as string;
    const extra = store.experiments.get(id)!.policy.slots.find((x) => x.phase === 'extra')!;
    await store.reserveRun(id, extra.id);
    const other = { ...s, root: tempDir('haive-bench-root-') };
    const moved = await bench(runArgs(other, ['--experiment', id]), deps);
    expect(moved.code).toBe(0);
    expect(readdirSync(path.join(other.root, 'experiments'))).toHaveLength(1);
  });

  it('refuses without a port, never touching the store or the artifact root', async () => {
    const s = await setup();
    const openStore = vi.fn();
    const r = await bench(runArgs(s), { openStore });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'runtime_document_missing' }]);
    expect(openStore).not.toHaveBeenCalled();
    expect(readdirSync(s.root)).toEqual([]);
  });

  it('the production deps wire no observation port and no judge port, so run stays refused', async () => {
    const prod = productionBenchDeps();
    expect(Object.keys(prod).sort()).toEqual([
      'loadReplay',
      'openCalibrationStore',
      'openRunRuntime',
      'openStore',
      'readSecret',
      'recoverResources',
    ]);
    expect('port' in prod).toBe(false);
    expect(Object.keys(prod).some((k) => /judge/i.test(k))).toBe(false);
    const s = await setup();
    const openStore = vi.fn();
    const r = await bench(runArgs(s), { ...prod, openStore });
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'runtime_document_missing' }]);
    expect(openStore).not.toHaveBeenCalled();
  });

  it('refuses without a database opener', async () => {
    const s = await setup();
    const r = await bench(runArgs(s), { port: new FakePort() });
    expect(r.lines).toEqual([{ result: 'refused', code: 'database_unavailable' }]);
    expect(r.code).toBe(3);
  });

  it('registers once, creates one experiment, prints event lines and resumes without resending', async () => {
    const s = await setup();
    const store = new FakeStore();
    const port = new FakePort();
    const deps: BenchDeps = { openStore: async () => store.handle(), port };
    const first = await bench(runArgs(s), deps);
    expect(first.code).toBe(0);
    expect(first.lines).toHaveLength(3);
    const experimentId = first.lines[0]!.experimentId as string;
    expect(first.lines[0]).toEqual({
      result: 'experiment',
      experimentId,
      planHash: s.planHash,
      created: true,
    });
    const events = first.lines.slice(1);
    for (const line of events) {
      expect(resultEventSchema.safeParse(line).success).toBe(true);
      expect(line.experimentId).toBe(experimentId);
    }
    expect(store.insertCalls).toBe(1);
    expect(store.createCalls).toBe(1);
    expect(port.executeCalls).toBe(2);
    expect(new Set(events.map((l) => l.slotId)).size).toBe(2);
    expect(readdirSync(path.join(s.root, 'packs'))).toHaveLength(1);
    expect(store.experiments.get(experimentId)!.policy.slots).toHaveLength(2);
    expect(store.closeCalls).toBe(1);

    const second = await bench(runArgs(s, ['--experiment', experimentId]), deps);
    expect(second.code).toBe(0);
    expect(port.executeCalls).toBe(2);
    expect(store.insertCalls).toBe(1);
    expect(store.createCalls).toBe(1);
    expect(second.lines[0]).toEqual({
      result: 'experiment',
      experimentId,
      planHash: s.planHash,
      created: false,
    });
    expect(second.out.slice(1)).toEqual(first.out.slice(1));
  });

  it('prints the experiment line first even when the port throws on execute', async () => {
    const s = await setup();
    const store = new FakeStore();
    const port = new FakePort();
    port.execute = async () => {
      throw new Error('port down');
    };
    const r = await bench(runArgs(s), { openStore: async () => store.handle(), port });
    expect(r.lines[0]).toMatchObject({
      result: 'experiment',
      planHash: s.planHash,
      created: true,
    });
    expect([...store.experiments.keys()]).toEqual([r.lines[0]!.experimentId]);
  });

  it('runs the extra slots of k=4 only when asked', async () => {
    const s = await setup({ k: 4 });
    const store = new FakeStore();
    const port = new FakePort();
    const deps: BenchDeps = { openStore: async () => store.handle(), port };
    const primary = await bench(runArgs(s), deps);
    expect(primary.lines).toHaveLength(3);
    const id = primary.lines[0]!.experimentId as string;
    const extra = await bench(runArgs(s, ['--experiment', id, '--phase', 'extra']), deps);
    expect(extra.lines).toHaveLength(3);
    expect(port.executeCalls).toBe(4);
    const exp = store.experiments.get(id)!;
    expect(exp.policy.slots).toHaveLength(4);
    expect(new Set(exp.policy.slots.map((x) => x.id)).size).toBe(4);
    const all = await bench(runArgs(s, ['--experiment', id, '--phase', 'all']), deps);
    expect(all.lines).toHaveLength(5);
    expect(port.executeCalls).toBe(4);
  });

  it('maps a preflight refusal to exit 3 with the experiment id to resume', async () => {
    const s = await setup();
    const store = new FakeStore();
    const port = new FakePort({ ok: false, code: 'auth_missing' });
    const r = await bench(runArgs(s), { openStore: async () => store.handle(), port });
    expect(r.code).toBe(3);
    expect(r.lines[0]).toMatchObject({ result: 'experiment', created: true });
    expect(r.lines[1]).toMatchObject({
      result: 'refused',
      code: 'preflight_refused',
      detail: 'auth_missing',
    });
    expect(typeof r.lines[1]!.experimentId).toBe('string');
    expect(port.executeCalls).toBe(0);
  });

  it('refuses a conflicting pack row, an unknown experiment and a different plan', async () => {
    const s = await setup();
    const store = new FakeStore();
    const m = s.pack.manifest;
    store.packs.set(`${m.packId}|${m.inputHash}|${m.keyHash}`, {
      manifest: m,
      artifactRef: `artifact:pack:sha256:${sha256('other')}`,
    });
    const port = new FakePort();
    const deps: BenchDeps = { openStore: async () => store.handle(), port };
    const conflict = await bench(runArgs(s), deps);
    expect(conflict.lines).toEqual([{ result: 'refused', code: 'pack_artifact_conflict' }]);
    expect(store.createCalls).toBe(0);
    expect(readdirSync(path.join(s.root, 'packs'))).toEqual([]);

    const fresh = new FakeStore();
    const freshDeps: BenchDeps = { openStore: async () => fresh.handle(), port };
    const missing = await bench(runArgs(s, ['--experiment', crypto.randomUUID()]), freshDeps);
    expect(missing.lines).toEqual([{ result: 'refused', code: 'experiment_missing' }]);
    const t = await setup({ k: 4 });
    const made = await bench(runArgs(t), freshDeps);
    const id = made.lines[0]!.experimentId as string;
    const mismatch = await bench(runArgs(s, ['--experiment', id]), freshDeps);
    expect(mismatch.lines).toEqual([{ result: 'refused', code: 'plan_mismatch' }]);
    expect(mismatch.code).toBe(3);
  });

  it('continues when a concurrent first run inserted the same pack, and refuses a different one', async () => {
    for (const same of [true, false]) {
      const s = await setup();
      const store = new FakeStore();
      const m = s.pack.manifest;
      const key = `${m.packId}|${m.inputHash}|${m.keyHash}`;
      const real = store.insertPack.bind(store);
      let calls = 0;
      store.insertPack = async (pack, ref) => {
        calls += 1;
        // the rival wins the insert between our getPack and ours
        await real(pack, same ? ref : `artifact:pack:sha256:${sha256('rival')}`);
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      };
      const deps: BenchDeps = { openStore: async () => store.handle(), port: new FakePort() };
      const r = await bench(runArgs(s), deps);
      expect(calls).toBe(1);
      expect(store.packs.has(key)).toBe(true);
      if (same) expect(r.lines[0]).toMatchObject({ result: 'experiment', created: true });
      else expect(r.lines).toEqual([{ result: 'refused', code: 'pack_artifact_conflict' }]);
    }
  });
});

describe('status, recover, replay', () => {
  async function ran() {
    const s = await setup();
    const store = new FakeStore();
    const port = new FakePort();
    const deps: BenchDeps = { openStore: async () => store.handle(), port };
    const first = await bench(runArgs(s), deps);
    return { s, store, port, deps, first, id: first.lines[0]!.experimentId as string };
  }

  it('reports counts per outcome and the ledger rows', async () => {
    const w = await ran();
    w.store.ledger = [
      {
        id: 'l1',
        experimentId: w.id,
        family: 'contestant',
        runId: null,
        observationId: null,
        reservedTokens: '5000',
        reservedUsd: '1.5',
        chargedTokens: null,
        chargedUsd: null,
        outcome: null,
        createdAt: 'x',
      },
    ];
    const r = await bench(['status', '--experiment', w.id], w.deps);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatchObject({
      result: 'status',
      experimentId: w.id,
      runs: 2,
      slots: 2,
      unfinalized: 0,
      stampedUnfinalized: 0,
      planHash: w.s.planHash,
    });
    // An experiment without judge calibration claims neither fresh nor reused calibration.
    expect(r.lines[0]).not.toHaveProperty('calibration');
    const outcomes = r.lines[0]!.outcomes as Record<string, number>;
    expect(Object.values(outcomes).reduce((a, b) => a + b, 0)).toBe(2);
    expect(r.lines[0]!.ledger).toEqual([
      {
        family: 'contestant',
        runId: null,
        reservedTokens: '5000',
        reservedUsd: '1.5',
        chargedTokens: null,
        chargedUsd: null,
        outcome: null,
      },
    ]);
    const missing = await bench(['status', '--experiment', crypto.randomUUID()], w.deps);
    expect(missing.code).toBe(3);
    expect(missing.lines).toEqual([{ result: 'refused', code: 'experiment_missing' }]);
    const none = await bench(['status', '--experiment', w.id], {});
    expect(none.lines).toEqual([{ result: 'refused', code: 'database_unavailable' }]);
  });

  it('recovers a stamped but unfinalized run as unknown and can cancel', async () => {
    const w = await ran();
    const t = await setup({ k: 4 });
    const made = await bench(runArgs(t, ['--phase', 'primary']), w.deps);
    const id = made.lines[0]!.experimentId as string;
    const extraSlot = [...w.store.experiments.get(id)!.policy.slots].find(
      (x) => x.phase === 'extra',
    )!;
    const run = await w.store.reserveRun(id, extraSlot.id);
    await w.store.markRunDispatched(run.id);
    const stat = await bench(['status', '--experiment', id], w.deps);
    expect(stat.lines[0]).toMatchObject({ unfinalized: 1, stampedUnfinalized: 1 });
    const rec = await bench(['recover', '--experiment', id, '--artifact-root', t.root], w.deps);
    expect(rec.code).toBe(0);
    expect(rec.lines[0]).toMatchObject({ result: 'recovered', experimentId: id });
    expect((rec.lines[0]!.unknown as string[]).length).toBe(1);
    const after = await bench(['status', '--experiment', id], w.deps);
    expect(after.lines[0]).toMatchObject({ unfinalized: 0, stampedUnfinalized: 0 });

    const canceled = await bench(
      ['recover', '--experiment', id, '--cancel', '--artifact-root', t.root],
      w.deps,
    );
    expect(canceled.lines[0]).toMatchObject({ result: 'cancelled', experimentId: id });
    expect(w.store.experiments.get(id)!.status).toBe('cancelled');
    const gone = await bench(
      ['recover', '--experiment', crypto.randomUUID(), '--artifact-root', t.root],
      w.deps,
    );
    expect(gone.code).toBe(3);
    expect(gone.lines).toEqual([{ result: 'refused', code: 'experiment_missing' }]);
  });

  it('treats an upper-case experiment or run id as its canonical spelling', async () => {
    const w = await ran();
    const t = await setup({ k: 4 });
    const made = await bench(runArgs(t, ['--phase', 'primary']), w.deps);
    const id = made.lines[0]!.experimentId as string;
    const extraSlot = w.store.experiments.get(id)!.policy.slots.find((x) => x.phase === 'extra')!;
    const run = await w.store.reserveRun(id, extraSlot.id);
    await w.store.markRunDispatched(run.id);
    const upper = id.toUpperCase();
    const rec = await bench(['recover', '--experiment', upper, '--artifact-root', t.root], w.deps);
    expect(rec.code).toBe(0);
    expect(rec.lines[0]).toMatchObject({ result: 'recovered', experimentId: id });
    const stat = await bench(['status', '--experiment', upper], w.deps);
    expect(stat.lines[0]).toMatchObject({ experimentId: id });
  });

  it('refuses recover under a root that never served the experiment and finalizes nothing', async () => {
    const w = await ran();
    const t = await setup({ k: 4 });
    const made = await bench(runArgs(t, ['--phase', 'primary']), w.deps);
    const id = made.lines[0]!.experimentId as string;
    const extraSlot = w.store.experiments.get(id)!.policy.slots.find((x) => x.phase === 'extra')!;
    const run = await w.store.reserveRun(id, extraSlot.id);
    await w.store.markRunDispatched(run.id);
    const other = tempDir('haive-bench-root-');
    for (const extra of [[], ['--cancel']]) {
      const refused = await bench(
        ['recover', '--experiment', id, ...extra, '--artifact-root', other],
        w.deps,
      );
      expect(refused.code).toBe(3);
      expect(refused.lines).toEqual([{ result: 'refused', code: 'root_mismatch' }]);
    }
    const stat = await bench(['status', '--experiment', id], w.deps);
    expect(stat.lines[0]).toMatchObject({ unfinalized: 1, stampedUnfinalized: 1 });
    expect(w.store.experiments.get(id)!.status).toBe('open');
    const ok = await bench(['recover', '--experiment', id, '--artifact-root', t.root], w.deps);
    expect(ok.lines[0]).toMatchObject({ result: 'recovered', experimentId: id });
  });

  it('marks a resumed experiment in the root it is resumed under', async () => {
    const w = await ran();
    const other = tempDir('haive-bench-root-');
    const resumed = await bench(
      runArgs({ ...w.s, root: other }, ['--experiment', w.id, '--phase', 'primary']),
      w.deps,
    );
    expect(resumed.code).toBe(0);
    const rec = await bench(['recover', '--experiment', w.id, '--artifact-root', other], w.deps);
    expect(rec.code).toBe(0);
  });

  it('clears the controller staging leftovers before recovering', async () => {
    const w = await ran();
    const args = ['recover', '--experiment', w.id, '--artifact-root', w.s.root];
    const clean = await bench(args, w.deps);
    const stale = path.join(w.s.root, 'staging', 'crashed-controller-leftover');
    writeFileSync(stale, 'x');
    expect(readdirSync(path.join(w.s.root, 'staging'))).toEqual(['crashed-controller-leftover']);
    const again = await bench(args, w.deps);
    expect(readdirSync(path.join(w.s.root, 'staging'))).toEqual([]);
    expect(again.code).toBe(0);
    expect(again.out).toEqual(clean.out);
  });

  it('refuses recover on an unsafe artifact root', async () => {
    const w = await ran();
    const r = await bench(['recover', '--experiment', w.id, '--artifact-root', 'rel'], w.deps);
    expect(r.code).toBe(3);
    expect(r.lines).toEqual([{ result: 'refused', code: 'unsafe_root' }]);
  });

  const replayArgs = (w: Awaited<ReturnType<typeof replayWorld>>, extra: string[] = []) => [
    'replay',
    '--run',
    w.runId,
    '--grader-version',
    'g1',
    '--artifact-root',
    w.s.root,
    ...extra,
  ];
  const grade: Grade = {
    schemaVersion: 1,
    graderVersion: 'g1',
    status: 'not_run',
    score: null,
    checks: [],
    trapRecall: null,
    precision: { value: null, provisional: true },
    unmatchedClaims: [],
    coverage: null,
    touchedTests: [],
  };

  async function replayWorld() {
    const w = await ran();
    return { ...w, runId: w.first.lines[1]!.runId as string };
  }

  it('refuses honestly in production: parser unavailable, missing run, missing key', async () => {
    const w = await replayWorld();
    const parser = await bench(replayArgs(w), w.deps);
    expect(parser.code).toBe(3);
    expect(parser.lines).toEqual([{ result: 'refused', code: 'parser_unavailable' }]);
    const run = await bench(
      [
        'replay',
        '--run',
        crypto.randomUUID(),
        '--grader-version',
        'g1',
        '--artifact-root',
        w.s.root,
      ],
      w.deps,
    );
    expect(run.lines).toEqual([{ result: 'refused', code: 'run_missing' }]);
    const key = await bench(replayArgs(w, ['--key-hash', sha256('other-key')]), w.deps);
    expect(key.lines).toEqual([{ result: 'refused', code: 'key_missing' }]);
    expect(key.code).toBe(3);
  });

  it('honours the caller replay store override', async () => {
    const w = await replayWorld();
    const getRun = vi.fn(async () => null);
    const result = await bench(replayArgs(w), {
      ...w.deps,
      replay: { store: { ...w.store, getRun } as never },
    });
    expect(result.lines).toEqual([{ result: 'refused', code: 'run_missing' }]);
    expect(getRun).toHaveBeenCalledWith(w.runId);
  });

  it('honours the caller replay artifacts override', async () => {
    const w = await replayWorld();
    const artifacts = await ArtifactStore.open(w.s.root);
    const getBundle = vi
      .spyOn(artifacts, 'getBundle')
      .mockRejectedValue(new ArtifactRefusal('missing'));
    const result = await bench(replayArgs(w), { ...w.deps, replay: { artifacts } });
    expect(result.lines).toEqual([{ result: 'refused', code: 'artifact_missing' }]);
    expect(getBundle).toHaveBeenCalledOnce();
  });

  it('prints identical lines when the same replay is repeated with injected ports', async () => {
    const w = await replayWorld();
    const deps: BenchDeps = {
      ...w.deps,
      replay: {
        parseAnswer: () => ({ parsed: true }),
        grade: () => ({ grade, identity: sha256('identity') }),
      },
    };
    const a = await bench(replayArgs(w), deps);
    const b = await bench(replayArgs(w), deps);
    expect(a.code).toBe(0);
    expect(a.lines[0]).toMatchObject({ result: 'replayed', gradeState: 'not_run', score: null });
    expect(b.out).toEqual(a.out);
    expect(w.store.grades.size).toBe(1);
  });

  describe('a run verified under a plan the replay key does not carry', () => {
    async function driftWorld() {
      const s = await setup();
      const store = new FakeStore();
      const port = new FakePort();
      port.execute = async () => ({
        ...okEvidence(),
        verifierEvidence: buildVerifierEvidence({
          verdict: 'unavailable',
          reason: 'verification_failed',
          record: null,
          planSha256: sha256('a plan'),
        }),
      });
      const deps: BenchDeps = {
        openStore: async () => store.handle(),
        port,
        replay: {
          parseAnswer: () => ({ parsed: true }),
          grade: () => ({ grade, identity: sha256('identity') }),
        },
      };
      const first = await bench(runArgs(s), deps);
      const runId = first.lines[1]!.runId as string;
      return { s, store, deps, runId };
    }
    const args = (w: Awaited<ReturnType<typeof driftWorld>>, extra: string[] = []) => [
      'replay',
      '--run',
      w.runId,
      '--grader-version',
      'g1',
      '--artifact-root',
      w.s.root,
      ...extra,
    ];

    it.each([[[]], [['--plan-drift', 'refuse']]])(
      'refuses with %j and stores no grade',
      async (extra) => {
        const w = await driftWorld();
        const r = await bench(args(w, extra), w.deps);
        expect(r.code).toBe(3);
        expect(r.lines).toEqual([{ result: 'refused', code: 'verifier_plan_drift' }]);
        expect(w.store.grades.size).toBe(0);
      },
    );

    it('regrade replays, prints the flag and stores one flagged grade', async () => {
      const w = await driftWorld();
      const r = await bench(args(w, ['--plan-drift', 'regrade']), w.deps);
      expect(r.code).toBe(0);
      expect(r.lines[0]).toMatchObject({
        result: 'replayed',
        planDrift: { mode: 'regrade', runPlanSha256: sha256('a plan'), keyPlanSha256: null },
      });
      expect(w.store.grades.size).toBe(1);
      const [row] = [...w.store.grades.values()];
      expect((row!.breakdown as Grade).coverage?.planDrift).toEqual({
        mode: 'regrade',
        runPlanSha256: sha256('a plan'),
        keyPlanSha256: null,
      });
    });
  });
});

describe('source boundaries of the new files', () => {
  const dir = path.resolve(import.meta.dirname, '../src/benchmark');
  const FILES = ['bench-plan.ts', 'bench-commands.ts', 'bench-runtime.ts'];
  const FORBIDDEN =
    /exec-core|invocation-kernel|cli-adapters|credential-broker|\/sandbox\/|\/queues\/|dispatcher|step-engine|^postgres$|^ioredis$/;
  function imports(file: string) {
    const text = readFileSync(path.join(dir, file), 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2024, true);
    const found: { spec: string; dynamic: boolean; typeOnly: boolean }[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
        found.push({
          spec: node.moduleSpecifier.text,
          dynamic: false,
          typeOnly: node.importClause?.isTypeOnly ?? false,
        });
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0]!)
      )
        found.push({ spec: node.arguments[0].text, dynamic: true, typeOnly: false });
      if (ts.isIdentifier(node) && node.text === 'console')
        found.push({ spec: 'console', dynamic: false, typeOnly: false });
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  it('imports no execution family, no console and no postgres/ioredis', () => {
    for (const file of FILES)
      for (const i of imports(file)) {
        if (i.spec === '../sandbox/sandbox-identity.js') {
          expect(imports('../sandbox/sandbox-identity.ts')).toEqual([]);
          continue;
        }
        expect(i.spec, `${file}: ${i.spec}`).not.toMatch(FORBIDDEN);
      }
    for (const file of FILES) expect(imports(file).some((i) => i.spec === 'console')).toBe(false);
  });

  it('loads database code only dynamically', () => {
    const heavy = /^(@haive\/database|@haive\/shared\/module-db)$/;
    for (const file of FILES)
      for (const i of imports(file).filter((x) => heavy.test(x.spec)))
        expect(i.dynamic, `${file}: ${i.spec}`).toBe(true);
    const runtime = imports('bench-runtime.ts');
    const staticValue = runtime.filter((i) => !i.dynamic && !i.typeOnly).map((i) => i.spec);
    expect(staticValue).toEqual([]);
    expect(runtime.filter((i) => i.dynamic).map((i) => i.spec)).toContain('@haive/database');
  });

  it('reaches the controller from the capture entry only through bench-names', () => {
    const benchFamily = imports('cli.ts')
      .filter((i) => !i.dynamic && !i.typeOnly && /\/bench-[a-z]+\.js$/.test(i.spec))
      .map((i) => i.spec);
    expect(benchFamily).toEqual(['./bench-names.js']);
    expect(imports('cli.ts').some((i) => i.dynamic && i.spec === './bench-commands.js')).toBe(true);
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const i of imports(file))
        if (!i.dynamic && !i.typeOnly && i.spec.startsWith('./'))
          walk(path.posix.join(path.posix.dirname(file), i.spec.replace(/\.js$/, '.ts')));
    };
    walk('cli.ts');
    for (const heavy of [
      'run.ts',
      'replay.ts',
      'settlement.ts',
      'bench-commands.ts',
      'bench-plan.ts',
      'bench-runtime.ts',
    ])
      expect(seen.has(heavy), heavy).toBe(false);
  });

  it('keeps the command list in one place', () => {
    expect(BENCH_COMMANDS).toHaveLength(16);
    expect(canonicalJson(BENCH_COMMANDS)).toBe(
      canonicalJson([
        'validate',
        'cohort',
        'composition',
        'dry-plan',
        'run',
        'status',
        'report',
        'recover',
        'replay',
        'credential',
        'runtime-pins',
        'vendor-hash',
        'key-verification',
        'key-plan-refs',
        'key-calibration',
        'verify-canary',
      ]),
    );
  });
});

describe('runtime planning command boundary', () => {
  it.each(['family_excluded', 'profile_refused', 'json_limit'] as const)(
    'prints a closed runtime refusal for %s before store access',
    async (detail) => {
      const s = await runtimeFixture();
      const canonical = packCodec.canonicalJson;
      let limited: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const dir = tempDir();
        await publishPack(s.pack, { parent: dir, name: 'pack' }, { private: true });
        if (detail === 'family_excluded') s.runtime.judge.profile.servedModel = 'judge-anthropic';
        if (detail === 'profile_refused') s.runtime.judge.profile.effort = 'none';
        if (detail === 'json_limit') {
          expect(packCodec.PACK_LIMITS.jsonBytes).toBe(512 * 1024);
          limited = vi
            .spyOn(packCodec, 'canonicalJson')
            .mockImplementation((value, overrides, arrays) => {
              const plan = value as { runtime?: unknown; cells?: unknown } | null;
              return canonical(
                value,
                plan?.runtime && plan?.cells ? { jsonBytes: 64 } : overrides,
                arrays,
              );
            });
        }
        const inputFile = path.join(dir, 'input.json');
        const runtimeFile = path.join(dir, 'runtime.json');
        writeFileSync(inputFile, JSON.stringify(s.input));
        writeFileSync(runtimeFile, JSON.stringify(s.runtime));
        const openStore = vi.fn();
        const result = await bench(
          [
            'dry-plan',
            '--pack',
            path.join(dir, 'pack'),
            '--input',
            inputFile,
            '--runtime',
            runtimeFile,
            '--vendor-dir',
            s.vendorDir,
          ],
          { openStore },
        );
        expect(result.code).toBe(3);
        expect(result.err).toEqual([]);
        expect(result.lines).toEqual([
          detail === 'json_limit'
            ? { result: 'refused', code: 'json_limit' }
            : { result: 'refused', code: 'judge_plan_refused', detail },
        ]);
        expect(openStore).not.toHaveBeenCalled();
      } finally {
        limited?.mockRestore();
        await rm(s.vendorDir, { recursive: true, force: true });
      }
    },
  );

  it('dry-plans without store or port access and run keeps its refusal order', async () => {
    const s = await runtimeFixture();
    try {
      const dir = tempDir();
      await publishPack(s.pack, { parent: dir, name: 'pack' }, { private: true });
      const inputFile = path.join(dir, 'input.json');
      const runtimeFile = path.join(dir, 'runtime.json');
      writeFileSync(inputFile, JSON.stringify(s.input));
      writeFileSync(runtimeFile, JSON.stringify(s.runtime));
      const args = [
        '--pack',
        path.join(dir, 'pack'),
        '--input',
        inputFile,
        '--runtime',
        runtimeFile,
        '--vendor-dir',
        s.vendorDir,
      ];
      const openStore = vi.fn(() => {
        throw new Error('store opened');
      });
      const lines: Line[] = [];
      const dryCode = await runBenchCommand(['dry-plan', ...args], {
        openStore,
        get port(): never {
          throw new Error('port built');
        },
        stdout: (l) => {
          lines.push(JSON.parse(l) as Line);
        },
        stderr: () => undefined,
      });
      expect(dryCode).toBe(0);
      expect(openStore).not.toHaveBeenCalled();
      const planHash = lines[0]!.planHash as string;
      const run = (hash: string, account: string, registry = '/unread-registry') =>
        bench(
          [
            'run',
            ...args,
            '--approved-plan-hash',
            hash,
            '--account-ref',
            account,
            '--artifact-root',
            path.join(dir, 'artifacts'),
            '--registry-dir',
            registry,
          ],
          { openStore },
        );
      expect((await run(sha256('wrong'), ACCOUNT)).lines[0]!.code).toBe('plan_not_approved');
      expect((await run(planHash, 'wrong')).lines[0]!.code).toBe('account_ref_mismatch');
      expect((await run(planHash, ACCOUNT)).lines[0]!.code).toBe('runtime_not_wired');
      expect((await run(planHash, ACCOUNT, 'relative')).code).toBe(2);
      expect(openStore).not.toHaveBeenCalled();
    } finally {
      await rm(s.vendorDir, { recursive: true, force: true });
    }
  });
});
