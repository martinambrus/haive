import { legacyRuntimeArgs } from './support/benchmark-enforcement-fake.js';
import path from 'node:path';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { resultEventSchema, type Grade } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { SANDBOX_UID } from '../src/sandbox/sandbox-identity.js';
import { BenchmarkStoreError } from '@haive/module-benchmarks/store';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import { ArtifactRefusal, ArtifactStore } from '../src/benchmark/artifacts.js';
import {
  ParserUnavailable,
  runBenchCommand,
  type BenchDeps,
} from '../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import * as runtimePlan from '../src/benchmark/runtime-plan.js';
import * as replay from '../src/benchmark/replay.js';
import * as scratch from '../src/benchmark/scratch.js';
import * as controller from '../src/benchmark/run.js';
import * as policy from '../src/benchmark/judging-policy.js';
import { restoreBaseFromPack } from '../src/benchmark/pack-restore.js';
import {
  openRunRuntime,
  RunRuntimeRefusal,
  type RunRuntimeDeps,
  type RunRuntime,
  type RunRuntimeInput,
} from '../src/benchmark/run-runtime.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import {
  ACCOUNT,
  FakePort,
  FakeStore,
  okEvidence,
  removeTempDirs,
  tempDir,
} from './support/benchmark-bench-support.js';
import { cleanToolUsage, CONTESTANT } from './support/benchmark-judge-evidence-fixture.js';
import { removeRuntimeTemplate, runtimeFixture } from './support/benchmark-runtime-plan-fixture.js';

const gates = vi.hoisted(() => ({ capture: true, grader: true }));
vi.mock('@haive/module-benchmarks/graders', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/graders')>()),
  checkPackGraderReadiness: () => ({ graderReady: gates.grader }),
}));
vi.mock('@haive/module-benchmarks/pack-admission', async (original) => ({
  ...(await original<typeof import('@haive/module-benchmarks/pack-admission')>()),
  checkPackCaptureReadiness: () => ({ runnable: gates.capture }),
}));

let template: Awaited<ReturnType<typeof runtimeFixture>>;
let source: string;
let approved: Awaited<ReturnType<typeof runtimePlan.buildRuntimePlan>>;
beforeAll(async () => {
  template = await runtimeFixture();
  approved = await runtimePlan.buildRuntimePlan(
    template.pack,
    template.input,
    template.runtime,
    template.vendorDir,
  );
  source = tempDir();
  await publishPack(template.pack, { parent: source, name: 'pack' }, { private: true });
  await writeFile(path.join(source, 'input.json'), canonicalJson(template.input));
  await writeFile(path.join(source, 'runtime.json'), canonicalJson(template.runtime));
});
afterEach(() => {
  gates.capture = gates.grader = true;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await rm(template.vendorDir, { recursive: true, force: true });
  await removeRuntimeTemplate();
  removeTempDirs();
});

async function world(runtime = true, nativeOnly = false, declareCandidates = false) {
  if (runtime && nativeOnly) {
    const build = runtimePlan.buildRuntimePlan;
    vi.spyOn(runtimePlan, 'buildRuntimePlan').mockImplementation(async (...args) => {
      const result = await build(...args);
      if (declareCandidates) return result;
      result.plan.judgeSlots = result.plan.judgeSlots!.filter((s) => s.kind !== 'candidate');
      result.experimentInput.policy.admission!.judgeSlots = result.plan.judgeSlots;
      result.planHash = sha256(canonicalJson(result.plan));
      result.experimentInput.policy.admission!.planHash = result.planHash;
      return result;
    });
  }
  const built = runtime
    ? nativeOnly
      ? await runtimePlan.buildRuntimePlan(
          template.pack,
          template.input,
          template.runtime,
          template.vendorDir,
        )
      : structuredClone(approved)
    : buildPlan(template.pack.manifest, template.input);
  const root = tempDir();
  const store = new FakeStore();
  const port: Omit<FakePort, 'execute'> & Pick<controller.ObservationPort, 'execute'> =
    new FakePort();
  port.execute = vi.fn(async () => {
    port.executeCalls += 1;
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
        rationale: 'A complete synthetic rationale.',
        confidence: 'high',
      }),
    );
    return evidence;
  });
  const close = vi.fn(async () => {});
  const judges = {
    getObservationBySlot: vi.fn(async () => null),
    reserveObservation: vi.fn(),
  };
  const judgePort = vi.fn();
  const handle = {
    ...store.handle(),
    port,
    judges,
    pricing: {},
    judgePort,
    close,
  } as unknown as RunRuntime;
  const openRunRuntime = vi.fn(async (_input: RunRuntimeInput) => handle);
  const openStore = vi.fn<NonNullable<BenchDeps['openStore']>>(async () => {
    const stored = store.handle();
    return {
      ...stored,
      judges: handle.judges,
      close: () => stored.close(),
    };
  });
  const loadReplay = vi.fn(productionBenchDeps().loadReplay!);
  const deps: BenchDeps = {
    openStore,
    openRunRuntime,
    loadReplay,
    controllerUid: () => SANDBOX_UID,
    ...(nativeOnly
      ? {}
      : {
          replay: {
            grade: () => ({
              identity: sha256('deterministic-runtime-control'),
              grade: {
                schemaVersion: 1 as const,
                graderVersion: GRADER_VERSION,
                status: 'graded' as const,
                score: 100,
                checks: [],
                trapRecall: null,
                precision: { value: null, provisional: false },
                unmatchedClaims: [],
                coverage: null,
                touchedTests: [],
              },
            }),
          },
        }),
  };
  const args = [
    'run',
    '--pack',
    path.join(source, 'pack'),
    '--input',
    path.join(source, 'input.json'),
    '--approved-plan-hash',
    built.planHash,
    '--account-ref',
    ACCOUNT,
    '--artifact-root',
    root,
    ...(runtime
      ? ['--runtime', path.join(source, 'runtime.json'), '--vendor-dir', template.vendorDir]
      : legacyRuntimeArgs(source)),
    '--registry-dir',
    path.join(root, 'empty-registry'),
  ];
  return {
    ...built,
    root,
    store,
    port,
    judges,
    judgePort,
    close,
    openRunRuntime,
    openStore,
    loadReplay,
    deps,
    args,
  };
}
async function invoke(args: string[], deps: BenchDeps) {
  const lines: Record<string, unknown>[] = [];
  const err: string[] = [];
  const code = await runBenchCommand(args, {
    ...deps,
    stdout: (line) => lines.push(JSON.parse(line)),
    stderr: (line) => err.push(line),
  });
  return { code, lines, err };
}
function replace(args: string[], flag: string, value: string) {
  const copy = [...args];
  copy[copy.indexOf(flag) + 1] = value;
  return copy;
}
async function noWrites(w: Awaited<ReturnType<typeof world>>) {
  expect(w.store.insertCalls).toBe(0);
  expect(w.store.createCalls).toBe(0);
  expect(w.store.runs.size).toBe(0);
  expect(await readdir(w.root)).toEqual([]);
}

async function noRunWrites(w: Awaited<ReturnType<typeof world>>) {
  expect(w.store.insertCalls).toBe(0);
  expect(w.store.createCalls).toBe(0);
  expect(w.store.runs.size).toBe(0);
  for (const dir of ['blobs/sha256', 'staging', 'journal', 'packs'])
    expect(await readdir(path.join(w.root, dir))).toEqual([]);
}

async function realRuntime(w: Awaited<ReturnType<typeof world>>) {
  const pricingClose = vi.fn(async () => {});
  const judge = {
    preflight: vi.fn(async () => ({ ok: true as const })),
    execute: vi.fn(),
  };
  const broker = { check: vi.fn(async () => ({}) as never), acquire: vi.fn(), finish: vi.fn() };
  const runtimeDeps: RunRuntimeDeps = {
    openPricing: async () => ({ db: {} as never, close: pricingClose }),
    openStore: async () => ({
      ...w.store.handle(),
      judges: {
        ...w.judges,
        markObservationDispatched: vi.fn(),
        finalizeObservation: vi.fn(),
        listUnfinalizedObservations: vi.fn(async () => []),
      },
      close: w.close,
    }),
    selectDocker: async () => async (args) => ({
      exitCode: 0,
      stdout: args.at(-1)! + '\n',
      stderr: '',
      timedOut: false,
    }),
    checkArtifactRoot: async () => {},
    broker,
    pricing: {
      loadFeedGate: async () => ({ autoUpdateEnabled: false, preferredFeed: null }),
      loadLivePrices: async (_db, provider, modelKey) => [
        {
          id: 'synthetic-price',
          provider,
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
    contestant: async () => w.port,
    judge: () => {
      w.judgePort();
      return judge;
    },
  };
  w.openRunRuntime.mockImplementation((input) => openRunRuntime(input, runtimeDeps));
  return { pricingClose, judge, broker };
}

describe('bench run opens its approved runtime', () => {
  it.each(
    (['open', 'getExperiment', 'listRuns', 'close'] as const).flatMap((stage) =>
      [false, true].map((abort) => ({ stage, abort })),
    ),
  )('T871-review-3 bounds resume precheck $stage with abort=$abort', async ({ stage, abort }) => {
    const w = await world();
    const exp = await w.store.createExperiment(w.experimentInput);
    w.store.createCalls = 0;
    Object.assign(w.deps, { runWaits: { openMs: 7, closeMs: 11 } });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    const hang = async () => {
      entered();
      await blocked;
    };
    const handle = w.store.handle();
    const close = vi.fn(handle.close);
    handle.close = close;
    if (stage === 'open')
      w.openStore.mockImplementationOnce(async () => {
        vi.useFakeTimers();
        await hang();
        return handle;
      });
    else {
      w.openStore.mockImplementationOnce(async () => {
        vi.useFakeTimers();
        return handle;
      });
      if (stage === 'close') close.mockImplementationOnce(hang);
      else if (stage === 'getExperiment') {
        const read = w.store.getExperiment.bind(w.store);
        vi.spyOn(w.store, 'getExperiment').mockImplementationOnce(async (id) => {
          await hang();
          return read(id);
        });
      } else {
        const read = w.store.listRuns.bind(w.store);
        vi.spyOn(w.store, 'listRuns').mockImplementationOnce(async (...args) => {
          await hang();
          return read(...args);
        });
      }
    }
    let result: Awaited<ReturnType<typeof invoke>> | undefined;
    const pending = invoke([...w.args, '--experiment', exp.id], w.deps).then(
      (value) => (result = value),
    );
    await started;
    if (abort) process.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(abort ? 1 : 7);
    const bounded = result;
    unblock();
    try {
      await pending;
      await vi.advanceTimersByTimeAsync(0);
      expect(bounded).toEqual({
        code: 3,
        err: [],
        lines: abort ? [] : [{ result: 'refused', code: 'database_unavailable' }],
      });
      expect(w.openRunRuntime).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      await noRunWrites(w);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(
    (['open', 'grading'] as const).flatMap((stage) =>
      (['reason', 'node', 'unrelated_abort', 'independent'] as const).map((kind) => ({
        stage,
        kind,
      })),
    ),
  )(
    'T871-review-3 classifies $kind during $stage after the command abort',
    async ({ stage, kind }) => {
      const w = await world();
      let signal!: AbortSignal;
      const fail = (): never => {
        process.emit('SIGTERM');
        if (kind === 'reason') throw signal.reason;
        if (kind === 'node')
          throw Object.assign(new Error('private-node', { cause: signal.reason }), {
            name: 'AbortError',
          });
        if (kind === 'unrelated_abort') throw new DOMException('private-abort', 'AbortError');
        throw new Error('private-independent');
      };
      const open = w.openRunRuntime.getMockImplementation()!;
      w.openRunRuntime.mockImplementation(async (input) => {
        signal = input.signal!;
        return stage === 'open' ? fail() : open(input);
      });
      if (stage === 'grading') w.deps.replay = { grade: fail };
      const cancelled = kind === 'reason' || kind === 'node';
      const result = await invoke(w.args, w.deps);
      expect(result).toEqual({
        code: cancelled ? 3 : 1,
        err: [],
        lines: cancelled
          ? stage === 'open'
            ? []
            : expect.any(Array)
          : expect.arrayContaining([{ result: 'failed', code: 'unexpected' }]),
      });
      expect(result.lines.some((line) => line.code === 'grading_failed')).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private-');
      if (stage === 'open') await noRunWrites(w);
      else expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it('T871-review-3 cancels admission during inner preflight without reserving', async () => {
    const w = await world();
    const runtime = await realRuntime(w);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    vi.spyOn(w.port, 'preflight').mockImplementationOnce(async () => {
      vi.useFakeTimers();
      entered();
      await blocked;
      return { ok: true };
    });
    let cancelled = false;
    const pending = runBenchCommand(w.args, {
      ...w.deps,
      stdout: (line) => {
        if (JSON.parse(line).result === 'cancelled') cancelled = true;
      },
    });
    await started;
    process.emit('SIGINT');
    await vi.advanceTimersByTimeAsync(1);
    const promptly = cancelled;
    expect(w.close).not.toHaveBeenCalled();
    unblock();
    try {
      expect(await pending).toBe(3);
      expect(promptly).toBe(true);
      expect(w.store.runs.size).toBe(0);
      expect(w.port.execute).not.toHaveBeenCalled();
      expect(w.judges.reserveObservation).not.toHaveBeenCalled();
      expect(runtime.broker.acquire).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['open', 'grading'] as const)(
    'T871-review-2 reports an unrelated AbortError from %s as unexpected',
    async (stage) => {
      const w = await world();
      const fail = () => {
        throw new DOMException('private-unrelated-abort', 'AbortError');
      };
      if (stage === 'open') w.openRunRuntime.mockImplementation(async () => fail());
      else w.deps.replay = { grade: fail };
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(1);
      expect(result.lines.at(-1)).toEqual({ result: 'failed', code: 'unexpected' });
      expect(JSON.stringify(result)).not.toContain('private-');
      if (stage === 'grading') expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it.each(['typed', 'unexpected', 'runtime', 'grading'] as const)(
    'T871-fix-1 preserves a %s error concurrent with a signal',
    async (stage) => {
      const w = await world();
      if (stage === 'typed') {
        w.deps.openStore = async () => {
          const handle = w.store.handle();
          handle.store.getExperiment = async () => {
            process.emit('SIGTERM');
            throw new BenchmarkStoreError('experiment_missing');
          };
          return handle;
        };
      } else if (stage === 'grading') {
        w.deps.replay = {
          grade: () => {
            process.emit('SIGINT');
            throw new Error('private-grading-error');
          },
        };
      } else {
        w.openRunRuntime.mockImplementation(async () => {
          process.emit('SIGTERM');
          throw stage === 'runtime'
            ? new RunRuntimeRefusal('image_missing', 'judge')
            : new Error('private-open-error');
        });
      }
      const result = await invoke(
        stage === 'typed' ? [...w.args, '--experiment', crypto.randomUUID()] : w.args,
        w.deps,
      );
      expect(result.code).toBe(stage === 'typed' || stage === 'runtime' ? 3 : 1);
      expect(result.lines.at(-1)).toEqual(
        stage === 'typed'
          ? { result: 'refused', code: 'store_experiment_missing' }
          : stage === 'runtime'
            ? { result: 'refused', code: 'image_missing', detail: 'judge' }
            : { result: 'failed', code: 'unexpected' },
      );
      expect(JSON.stringify(result)).not.toContain('private-');
      if (stage === 'typed') expect(w.store.closeCalls).toBe(1);
      if (stage === 'grading') expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'T871-fix-1 handles an aborted opener with cleanup failure=%s',
    async (cleanupFailed) => {
      const w = await world();
      w.openRunRuntime.mockImplementation(async ({ signal }) => {
        process.emit('SIGTERM');
        if (cleanupFailed) Object.assign(signal!.reason, { cleanupCode: 'cleanup_unverified' });
        throw signal!.reason;
      });
      const result = await invoke(w.args, w.deps);
      expect(result).toEqual({
        code: 3,
        err: [],
        lines: cleanupFailed ? [{ result: 'refused', code: 'cleanup_unverified' }] : [],
      });
      expect(w.port.execute).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'T871-fix-2 reports finalized slots after a signal with judged=%s',
    async (judged) => {
      const w = await world(true, judged, judged);
      const runtime = await realRuntime(w);
      const finalize = w.store.finalizeRun.bind(w.store);
      vi.spyOn(w.store, 'finalizeRun').mockImplementation(async (...args) => {
        const row = await finalize(...args);
        if (w.store.runs.size === 2) process.emit('SIGTERM');
        return row;
      });
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(3);
      const events = result.lines
        .filter((line) => 'schemaVersion' in line)
        .map((line) => resultEventSchema.parse(line));
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.runId)).toEqual([...w.store.runs.keys()]);
      expect(events.every((event) => event.outcome === 'succeeded')).toBe(true);
      expect(result.lines.filter((line) => line.code === 'aborted')).toEqual(
        judged
          ? events.map((event) => ({
              result: 'refused',
              code: 'aborted',
              experimentId: event.experimentId,
              slotId: event.slotId,
              runId: event.runId,
            }))
          : [],
      );
      expect(w.port.execute).toHaveBeenCalledTimes(2);
      expect(runtime.judge.execute).not.toHaveBeenCalled();
      expect(w.judges.reserveObservation).not.toHaveBeenCalled();
      expect(w.close).toHaveBeenCalledOnce();
      expect(runtime.pricingClose).toHaveBeenCalledOnce();
      expect(runtime.broker.acquire).not.toHaveBeenCalled();
    },
  );

  it('T871-fix-2 cancels an unsent slot when signalled before real runtime preflight', async () => {
    const w = await world();
    const runtime = await realRuntime(w);
    w.deps.loadPack = async (row) => {
      process.emit('SIGINT');
      return row.manifest;
    };
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    const events = result.lines
      .filter((line) => 'schemaVersion' in line)
      .map((line) => resultEventSchema.parse(line));
    expect(events).toHaveLength(0);
    expect(result.lines).toContainEqual({
      result: 'cancelled',
      experimentId: [...w.store.experiments.keys()][0],
      slotId: w.plan.slots[0]!.id,
      dispatchedAt: null,
    });
    expect(result.lines.some((line) => line.result === 'refused')).toBe(false);
    expect(result.lines.at(-1)).toMatchObject({
      result: 'not_started',
      slotIds: [w.plan.slots[1]!.id],
    });
    const rows = [...w.store.runs.values()];
    expect(rows).toHaveLength(0);
    expect(w.port.execute).not.toHaveBeenCalled();
    expect(w.close).toHaveBeenCalledOnce();
    expect(runtime.pricingClose).toHaveBeenCalledOnce();
  });

  it('T871-review-2 cancels a slot signalled during a hung runtime broker check without a reservation', async () => {
    const w = await world();
    const runtime = await realRuntime(w);
    const open = w.openRunRuntime.getMockImplementation()!;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    w.openRunRuntime.mockImplementation(async (input) => {
      const handle = await open(input);
      vi.useFakeTimers();
      runtime.broker.check.mockImplementationOnce(async () => {
        process.emit('SIGTERM');
        entered();
        await blocked;
        return {} as never;
      });
      return handle;
    });
    try {
      let settled = false;
      const pending = invoke(w.args, w.deps);
      void pending.then(() => (settled = true));
      await started;
      await vi.advanceTimersByTimeAsync(1);
      const promptly = settled;
      unblock();
      const result = await pending;
      expect(promptly).toBe(true);
      expect(result.code).toBe(3);
      expect(result.lines).toContainEqual({
        result: 'cancelled',
        experimentId: [...w.store.experiments.keys()][0],
        slotId: w.plan.slots[0]!.id,
        dispatchedAt: null,
      });
      expect(result.lines.some((line) => line.result === 'refused')).toBe(false);
      expect(w.store.runs.size).toBe(0);
      expect(w.port.execute).not.toHaveBeenCalled();
      expect(w.judges.reserveObservation).not.toHaveBeenCalled();
      expect(runtime.broker.acquire).not.toHaveBeenCalled();
      expect(w.close).toHaveBeenCalledOnce();
      expect(runtime.pricingClose).toHaveBeenCalledOnce();
    } finally {
      unblock();
      vi.useRealTimers();
    }
  });

  it('T871-fix-2 forwards mid-send abort through the real runtime wrapper', async () => {
    const w = await world();
    const runtime = await realRuntime(w);
    const release = vi.fn(async () => {});
    Object.assign(w.port, {
      prove: vi.fn(async (_req: unknown, opts: { signal: AbortSignal }) => {
        expect(opts.signal.aborted).toBe(false);
        return { ok: true as const, proof: { release } };
      }),
    });
    let aborted = false;
    w.port.execute = vi.fn(async (_req, opts) => {
      const pending = new Promise<never>((_resolve, reject) => {
        opts.signal!.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(opts.signal!.reason);
          },
          { once: true },
        );
      });
      process.emit('SIGTERM');
      return pending;
    });
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    const events = result.lines
      .filter((line) => 'schemaVersion' in line)
      .map((line) => resultEventSchema.parse(line));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: 'unknown', gradeState: 'not_run' });
    expect([...w.store.runs.values()][0]).toMatchObject({
      outcome: 'unknown',
      dispatchedAt: expect.any(String),
    });
    expect(result.lines.at(-1)).toMatchObject({
      result: 'not_started',
      slotIds: [w.plan.slots[1]!.id],
    });
    expect(aborted).toBe(true);
    expect(w.port.execute).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(w.close).toHaveBeenCalledOnce();
    expect(runtime.pricingClose).toHaveBeenCalledOnce();
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'T871-5 honours %s mid-send and settles the stamped run without a resend',
    async (name) => {
      const w = await world();
      let cancelled = false;
      const release = vi.fn(async () => {});
      Object.assign(w.port, {
        prove: vi.fn(async () => ({ ok: true as const, proof: { release } })),
      });
      w.port.execute = vi.fn<controller.ObservationPort['execute']>(async (_req, opts) => {
        const pending = new Promise<never>((_resolve, reject) => {
          opts.signal!.addEventListener(
            'abort',
            () => {
              cancelled = true;
              reject(new DOMException('synthetic abort', 'AbortError'));
            },
            { once: true },
          );
        });
        process.emit(name);
        return pending;
      });
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(3);
      expect(cancelled).toBe(true);
      expect(w.port.execute).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      const rows = [...w.store.runs.values()];
      expect(rows).toHaveLength(1);
      expect(rows[0]!.dispatchedAt).not.toBeNull();
      expect(rows[0]!.outcome).not.toBeNull();
      const events = result.lines
        .filter((line) => 'schemaVersion' in line)
        .map((line) => resultEventSchema.parse(line));
      expect(events).toHaveLength(1);
      expect(events[0]!.gradeState).toBe('not_run');
      expect(result.lines.at(-1)).toMatchObject({
        result: 'not_started',
        slotIds: [w.plan.slots[1]!.id],
      });
      expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it.each(['plan', 'artifacts', 'opening'] as const)(
    'T871-4 refuses new work after a signal during %s',
    async (stage) => {
      const w = await world();
      if (stage === 'plan') {
        const build = runtimePlan.buildRuntimePlan;
        vi.spyOn(runtimePlan, 'buildRuntimePlan').mockImplementation(async (...args) => {
          const result = await build(...args);
          process.emit('SIGTERM');
          return result;
        });
      }
      if (stage === 'artifacts') {
        const open = ArtifactStore.open;
        vi.spyOn(ArtifactStore, 'open').mockImplementation(async (...args) => {
          const result = await open(...args);
          process.emit('SIGINT');
          return result;
        });
      }
      if (stage === 'opening') {
        const open = w.openRunRuntime.getMockImplementation()!;
        w.openRunRuntime.mockImplementation(async () => {
          process.emit('SIGTERM');
          return open({} as RunRuntimeInput);
        });
      }
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(3);
      expect(w.store.insertCalls).toBe(0);
      expect(w.store.createCalls).toBe(0);
      expect(w.port.execute).not.toHaveBeenCalled();
      expect(w.openRunRuntime).toHaveBeenCalledTimes(stage === 'opening' ? 1 : 0);
      expect(w.close).toHaveBeenCalledTimes(stage === 'opening' ? 1 : 0);
      if (stage === 'opening')
        expect(w.openRunRuntime.mock.calls[0]![0]).toMatchObject({
          signal: expect.any(AbortSignal),
        });
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'T871-4 a second %s asks cleanup before exit 130',
    async (name) => {
      const w = await world();
      const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
      const exits: number[] = [];
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        expect(w.close).toHaveBeenCalledOnce();
        exits.push(Number(code));
        throw new Error('synthetic-exit');
      });
      w.port.execute = vi.fn(async () => {
        process.emit(name);
        process.emit(name === 'SIGINT' ? 'SIGTERM' : 'SIGINT');
        return okEvidence();
      });
      await invoke(w.args, w.deps);
      expect(exits).toEqual([130]);
      expect(w.close).toHaveBeenCalledOnce();
      expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
      expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
    },
  );

  it.each(['grader', 'grade_read', 'run_read', 'grade_append'] as const)(
    'T871-3 reports later slots after unexpected %s failure',
    async (stage) => {
      const w = await world();
      const error = new Error('private-grading-value');
      if (stage === 'grader') {
        const grade = vi.fn(w.deps.replay!.grade!);
        grade.mockRejectedValueOnce(error);
        w.deps.replay = { grade };
      }
      if (stage === 'grade_read') vi.spyOn(w.store, 'listGrades').mockRejectedValueOnce(error);
      if (stage === 'grade_append') vi.spyOn(w.store, 'appendGrade').mockRejectedValueOnce(error);
      if (stage === 'run_read') {
        const runSlots = controller.runSlots;
        vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => {
          const ran = await runSlots(...args);
          const first = ran.results[0]!.result;
          if (first.status === 'finalized') first.result = null as never;
          vi.spyOn(w.store, 'getRun').mockRejectedValueOnce(error);
          return ran;
        });
      }
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(3);
      const events = result.lines
        .filter((line) => 'schemaVersion' in line)
        .map((line) => resultEventSchema.parse(line));
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ gradeState: 'unavailable', gradeRef: null });
      expect(events[1]).toMatchObject({ gradeState: 'graded', outcome: 'succeeded' });
      expect(result.lines).toContainEqual({
        result: 'refused',
        code: 'grading_failed',
        experimentId: events[0]!.experimentId,
        slotId: events[0]!.slotId,
        runId: events[0]!.runId,
      });
      expect(JSON.stringify(result)).not.toContain('private-grading-value');
      expect(w.port.execute).toHaveBeenCalledTimes(2);
      expect(w.close).toHaveBeenCalledOnce();
    },
  );

  it('T871-3 never turns a grading AbortError into grading_failed', async () => {
    const w = await world();
    w.deps.replay = {
      grade: () => {
        throw new DOMException('private-abort', 'AbortError');
      },
    };
    const result = await invoke(w.args, w.deps);
    expect(result.code).not.toBe(0);
    expect(result.lines.some((line) => line.code === 'grading_failed')).toBe(false);
    expect(w.close).toHaveBeenCalledOnce();
  });

  it.each(['runtime_document_missing', 'registry_dir_missing', 'runtime_not_wired'] as const)(
    'T871-2 distinguishes %s before any handle or artifact write',
    async (code) => {
      const w = await world(code !== 'runtime_document_missing');
      let args = w.args;
      if (code === 'runtime_document_missing') {
        args = [...args];
        args.splice(args.indexOf('--runtime'), 4);
      }
      if (code === 'registry_dir_missing') {
        args = [...args];
        args.splice(args.indexOf('--registry-dir'), 2);
      }
      if (code === 'runtime_not_wired') delete w.deps.openRunRuntime;
      const result = await invoke(args, w.deps);
      if (code === 'runtime_document_missing') {
        expect(result).toMatchObject({ code: 2, lines: [] });
        expect(result.err[0]).toMatch(/^usage: bench run /);
      } else {
        expect(result).toMatchObject({
          code: 3,
          lines: [{ result: 'refused', code }],
          err: [],
        });
      }
      expect(w.openRunRuntime).not.toHaveBeenCalled();
      expect(w.openStore).not.toHaveBeenCalled();
      await noWrites(w);
    },
  );

  it.each(['experiment_missing', 'plan_mismatch', 'root_mismatch', 'store_error'] as const)(
    'T871-1 checks %s through a closed read handle before runtime open',
    async (code) => {
      const w = await world();
      const exp = await w.store.createExperiment(w.experimentInput);
      if (code === 'experiment_missing') w.store.experiments.clear();
      if (code === 'plan_mismatch') exp.policy.admission!.planHash = sha256('wrong-plan');
      if (code === 'root_mismatch') {
        const run = await w.store.reserveRun(exp.id, w.plan.slots[0]!.id);
        await w.store.markRunDispatched(run.id);
      }
      if (code === 'store_error')
        vi.spyOn(w.store, 'getExperiment').mockRejectedValue(new Error('private-store-value'));
      w.store.insertCalls = w.store.createCalls = 0;
      w.openRunRuntime.mockRejectedValue(new RunRuntimeRefusal('preflight_refused'));
      const result = await invoke([...w.args, '--experiment', exp.id], w.deps);
      expect(result).toMatchObject({
        code: code === 'store_error' ? 1 : 3,
        lines: [
          code === 'store_error'
            ? { result: 'failed', code: 'unexpected' }
            : { result: 'refused', code },
        ],
      });
      expect(w.openRunRuntime).not.toHaveBeenCalled();
      expect(w.openStore).toHaveBeenCalledOnce();
      expect(w.store.closeCalls).toBe(1);
      expect(w.store.insertCalls).toBe(0);
      expect(w.store.createCalls).toBe(0);
      expect(w.port.execute).not.toHaveBeenCalled();
    },
  );

  it('T871-1 closes the resume read handle before opening the execution runtime', async () => {
    const w = await world();
    const first = await invoke(w.args, w.deps);
    const open = w.openRunRuntime.getMockImplementation()!;
    w.openRunRuntime.mockImplementation(async () => {
      expect(w.store.closeCalls).toBe(1);
      return open({} as RunRuntimeInput);
    });
    expect(
      (await invoke([...w.args, '--experiment', first.lines[0]!.experimentId as string], w.deps))
        .code,
    ).toBe(0);
    expect(w.port.execute).toHaveBeenCalledTimes(2);
    expect(w.close).toHaveBeenCalledTimes(2);
  });

  it.each([
    'plan_not_approved',
    'account_ref_mismatch',
    'capture_not_ready',
    'grader_not_ready',
    'unsafe_root',
  ])('checks %s before the opener or any write', async (code) => {
    const w = await world();
    let args = w.args;
    if (code === 'plan_not_approved') args = replace(args, '--approved-plan-hash', sha256('wrong'));
    if (code === 'account_ref_mismatch') args = replace(args, '--account-ref', 'other');
    if (code === 'capture_not_ready') gates.capture = false;
    if (code === 'grader_not_ready') gates.grader = false;
    if (code === 'unsafe_root') args = replace(args, '--artifact-root', 'relative');
    expect(await invoke(args, w.deps)).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code }],
    });
    expect(w.openRunRuntime).not.toHaveBeenCalled();
    expect(w.openStore).not.toHaveBeenCalled();
    await noWrites(w);
  });

  it('uses the runtime store, passes locators and publishes the approved policy before creation', async () => {
    const w = await world();
    const create = vi.spyOn(w.store, 'createExperiment').mockImplementation(async (input) => {
      const artifacts = await ArtifactStore.open(w.root);
      const loaded = await policy.loadJudgingPolicy(artifacts, w.plan.cohort.judge.policyHash!);
      expect(policy.judgingPolicyHash(loaded)).toBe(w.plan.cohort.judge.policyHash);
      return FakeStore.prototype.createExperiment.call(w.store, input);
    });
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(0);
    expect(create).toHaveBeenCalledOnce();
    expect(w.openRunRuntime).toHaveBeenCalledExactlyOnceWith({
      plan: w.plan,
      planHash: w.planHash,
      artifacts: expect.any(ArtifactStore),
      registryDir: path.join(w.root, 'empty-registry'),
      vendorDir: template.vendorDir,
      signal: expect.any(AbortSignal),
    });
    expect(w.openStore).not.toHaveBeenCalled();
    expect(w.close).toHaveBeenCalledOnce();
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
  });

  it('an injected contestant port never opens the execution runtime', async () => {
    const w = await world();
    expect((await invoke(w.args, { ...w.deps, port: w.port })).code).toBe(0);
    expect(w.openRunRuntime).not.toHaveBeenCalled();
    expect(w.openStore).toHaveBeenCalledOnce();
    expect(w.store.closeCalls).toBe(1);
  });

  it.each(['refused', 'thrown'])('closes exactly once after a slot is %s', async (mode) => {
    const w = await world();
    if (mode === 'thrown')
      vi.spyOn(w.store, 'createExperiment').mockRejectedValue(
        new Error('do not publish this value'),
      );
    else w.port.preflight = vi.fn(async () => ({ ok: false as const, code: 'blocked' }));
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(mode === 'thrown' ? 1 : 3);
    expect(w.close).toHaveBeenCalledOnce();
    expect(w.port.execute).not.toHaveBeenCalled();
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it('reports the closed opener code and secondary cleanup code before any durable write', async () => {
    const w = await world();
    const refusal = new RunRuntimeRefusal('preflight_refused', 'ref_unknown');
    refusal.cleanupCode = 'cleanup_unverified';
    w.openRunRuntime.mockRejectedValue(refusal);
    expect(await invoke(w.args, w.deps)).toMatchObject({
      code: 3,
      lines: [
        {
          result: 'refused',
          code: 'preflight_refused',
          detail: 'ref_unknown',
          cleanupCode: 'cleanup_unverified',
        },
      ],
    });
    expect(w.openStore).not.toHaveBeenCalled();
    expect(w.close).not.toHaveBeenCalled();
    expect(w.judgePort).not.toHaveBeenCalled();
    // ArtifactStore.open may initialize its private layout; no pack, blob or journal is published.
    expect(w.store.insertCalls).toBe(0);
    expect(w.store.createCalls).toBe(0);
    const artifacts = await ArtifactStore.open(w.root);
    expect(await readdir(path.join(artifacts.root, 'packs'))).toEqual([]);
    expect(await readdir(artifacts.root)).not.toContain('experiments');
  });

  it('reports cleanup separately without replacing successful slot events', async () => {
    const w = await world();
    w.close.mockRejectedValue(new Error('private cleanup text'));
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    expect(result.lines.at(-1)).toEqual({ result: 'refused', code: 'cleanup_unverified' });
    const events = result.lines.filter((line) => 'schemaVersion' in line);
    expect(events).toHaveLength(2);
    expect(events.every((line) => line.outcome === 'succeeded')).toBe(true);
    expect(w.close).toHaveBeenCalledOnce();
  });

  it('keeps the primary refusal when cleanup also fails', async () => {
    const w = await world();
    w.port.preflight = vi.fn(async () => ({ ok: false as const, code: 'blocked' }));
    w.close.mockRejectedValue(new Error('private cleanup text'));
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    expect(result.lines).toContainEqual(
      expect.objectContaining({ code: 'preflight_refused', detail: 'blocked' }),
    );
    expect(result.lines.at(-1)).toEqual({ result: 'refused', code: 'cleanup_unverified' });
    expect(w.close).toHaveBeenCalledOnce();
  });

  it('closes the runtime and removes replay scratch after a thrown native grader', async () => {
    const w = await world();
    const scratchRoot = tempDir();
    w.deps.scratchRoot = scratchRoot;
    w.deps.replay = {
      grade: () => {
        throw new Error('private grading text');
      },
    };
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    expect(result.lines.filter((line) => line.gradeState === 'unavailable')).toHaveLength(2);
    expect(result.lines.filter((line) => line.code === 'grading_failed')).toHaveLength(2);
    expect(w.close).toHaveBeenCalledOnce();
    expect(await readdir(scratchRoot)).toEqual([]);
    expect(w.store.grades.size).toBe(0);
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it.each([
    [new replay.ReplayRefusal('artifact_missing'), 'artifact_missing'],
    [new ParserUnavailable(), 'parser_unavailable'],
    [new ArtifactRefusal('missing', 'private artifact text'), 'missing'],
    [new BenchmarkStoreError('grade_exists'), 'store_grade_exists'],
  ] as const)('continues slot reporting after a typed grading refusal %s', async (error, code) => {
    const w = await world();
    const grade = vi.fn<NonNullable<replay.ReplayDeps['grade']>>((input) => {
      const graded = replay.defaultGrade(input);
      return { ...graded, grade: { ...graded.grade, status: 'graded', score: 1 } };
    });
    grade.mockRejectedValueOnce(error);
    w.deps.replay = { grade };
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    const events = result.lines
      .filter((line) => 'schemaVersion' in line)
      .map((line) => resultEventSchema.parse(line));
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      gradeState: 'unavailable',
      gradeRef: null,
      outcome: 'succeeded',
    });
    expect(events[1]).toMatchObject({
      gradeState: 'graded',
      gradeRef: expect.any(Object),
      outcome: 'succeeded',
    });
    expect(result.lines).toContainEqual({
      result: 'refused',
      code,
      experimentId: events[0]!.experimentId,
      slotId: events[0]!.slotId,
      runId: events[0]!.runId,
    });
    expect(grade).toHaveBeenCalledTimes(2);
    expect(w.store.grades.size).toBe(1);
    expect(w.close).toHaveBeenCalledOnce();
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it('prints not_started after a typed grading refusal', async () => {
    const w = await world();
    const runSlots = controller.runSlots;
    vi.spyOn(controller, 'runSlots').mockImplementation(async (...args) => ({
      ...(await runSlots(...args)),
      notStarted: ['held-slot'],
    }));
    w.deps.replay = {
      grade: () => {
        throw new ParserUnavailable();
      },
    };
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(3);
    expect(result.lines.at(-1)).toEqual({
      result: 'not_started',
      experimentId: expect.any(String),
      slotIds: ['held-slot'],
    });
    expect(result.lines.filter((line) => line.gradeState === 'unavailable')).toHaveLength(2);
    expect(w.close).toHaveBeenCalledOnce();
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'unwinds and removes handlers after %s during a slot',
    async (signal) => {
      const w = await world();
      const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
      let slotSignal: AbortSignal | undefined;
      let handlerPresent = false;
      w.port.execute = vi.fn<controller.ObservationPort['execute']>(async (_req, opts) => {
        slotSignal = opts.signal;
        handlerPresent = process.listeners(signal).length === before[signal].length + 1;
        process.emit(signal);
        return okEvidence();
      });
      const result = await invoke(w.args, w.deps);
      expect(handlerPresent).toBe(true);
      expect(slotSignal).toBeInstanceOf(AbortSignal);
      expect(slotSignal!.aborted).toBe(true);
      expect(result.code).not.toBe(0);
      expect(w.port.execute).toHaveBeenCalledOnce();
      expect(w.close).toHaveBeenCalledOnce();
      expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
      expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
      expect(result.lines.at(-1)).toMatchObject({ result: 'not_started' });
    },
  );

  it.each(['success', 'opener_refusal', 'thrown'] as const)(
    'removes signal handlers after %s',
    async (mode) => {
      const w = await world();
      const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
      if (mode === 'opener_refusal')
        w.openRunRuntime.mockRejectedValue(new RunRuntimeRefusal('preflight_refused'));
      if (mode === 'thrown')
        vi.spyOn(w.store, 'createExperiment').mockRejectedValue(new Error('private text'));
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(mode === 'success' ? 0 : mode === 'thrown' ? 1 : 3);
      expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
      expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
      expect(w.close).toHaveBeenCalledTimes(mode === 'opener_refusal' ? 0 : 1);
    },
  );

  it('exits nonzero when interrupted in the final slot with no slots left to start', async () => {
    const w = await world();
    const execute = w.port.execute;
    let calls = 0;
    w.port.execute = vi.fn<controller.ObservationPort['execute']>(async (req, opts) => {
      if (++calls === 2) process.emit('SIGTERM');
      return execute(req, opts);
    });
    const result = await invoke(w.args, w.deps);
    expect(calls).toBe(2);
    expect(result.lines.some((line) => line.result === 'not_started')).toBe(false);
    expect(result.code).toBe(3);
    expect(w.close).toHaveBeenCalledOnce();
  });

  it('refuses a policy hash mismatch before the opener or a blob write', async () => {
    const w = await world();
    const altered = structuredClone(w.plan);
    altered.cohort.judge.policyHash = sha256('different');
    vi.spyOn(runtimePlan, 'buildRuntimePlan').mockResolvedValue({ ...w, plan: altered });
    const publish = vi.spyOn(policy, 'publishJudgingPolicy');
    expect(await invoke(w.args, w.deps)).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code: 'judging_policy_invalid' }],
    });
    expect(publish).not.toHaveBeenCalled();
    expect(w.openRunRuntime).not.toHaveBeenCalled();
    await noWrites(w);
  });

  it.each([true, false])(
    'refuses concurrency > 1 with a closed code (runtime=%s)',
    async (runtime) => {
      const w = await world(runtime);
      expect(await invoke([...w.args, '--concurrency', '2'], w.deps)).toMatchObject({
        code: 3,
        lines: [{ result: 'refused', code: 'concurrency_unsupported' }],
        err: [],
      });
      expect(w.openRunRuntime).not.toHaveBeenCalled();
      expect(w.openStore).not.toHaveBeenCalled();
      await noWrites(w);
    },
  );

  it.each([0, 1001])(
    'names unsupported controller uid %i before opening execution',
    async (uid) => {
      const w = await world();
      w.deps.controllerUid = () => uid;
      expect(await invoke(w.args, w.deps)).toMatchObject({
        code: 3,
        lines: [{ result: 'refused', code: 'controller_uid_mismatch' }],
      });
      expect(w.openRunRuntime).not.toHaveBeenCalled();
      await noWrites(w);
    },
  );

  it.each([0, 1001])('defaults to the process uid %i when no seam is supplied', async (uid) => {
    const w = await world();
    delete w.deps.controllerUid;
    vi.spyOn(process, 'getuid').mockReturnValue(uid);
    expect(await invoke(w.args, w.deps)).toMatchObject({
      code: 3,
      lines: [{ result: 'refused', code: 'controller_uid_mismatch' }],
    });
    expect(w.openRunRuntime).not.toHaveBeenCalled();
    await noWrites(w);
  });
});

describe('native grades and zero judge sends', () => {
  it('native-only controls enter the runtime and close its handle', async () => {
    const w = await world(true, true);
    expect(w.deps.port).toBeUndefined();
    expect(w.plan.judgeSlots!.some((slot) => slot.kind === 'candidate')).toBe(false);
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(0);
    expect(w.openRunRuntime).toHaveBeenCalledOnce();
    expect(w.openStore).not.toHaveBeenCalled();
    expect(w.close).toHaveBeenCalledOnce();
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
  });

  it('uses the approved nondefault grader options and later replay appends nothing', async () => {
    const w = await world(true, true, true);
    const runtime = {
      ...template.runtime,
      judgingPolicy: { ...template.runtime.judgingPolicy, graderOptions: { maxClaimChars: 80 } },
    };
    const built = await runtimePlan.buildRuntimePlan(
      template.pack,
      template.input,
      runtime,
      template.vendorDir,
    );
    const runtimeFile = path.join(tempDir(), 'runtime.json');
    await writeFile(runtimeFile, canonicalJson(runtime));
    const args = replace(
      replace(w.args, '--runtime', runtimeFile),
      '--approved-plan-hash',
      built.planHash,
    );
    const execute = w.port.execute;
    w.port.execute = vi.fn<controller.ObservationPort['execute']>(async (req, opts) => {
      const evidence = await execute(req, opts);
      evidence.answer = Buffer.from(
        JSON.stringify({
          recommended: EXECUTION_PATHS[0],
          rationale: 'x'.repeat(100),
          confidence: 'high',
        }),
      );
      return evidence;
    });
    const result = await invoke(args, w.deps);
    expect(result.code).toBe(0);
    expect(
      result.lines.slice(1).every((e) => e.gradeState === 'invalid_output' && e.gradeRef !== null),
    ).toBe(true);
    expect(w.store.grades.size).toBe(2);
    const append = vi.spyOn(w.store, 'appendGrade');
    const replayed = await invoke(
      [
        'replay',
        '--run',
        result.lines[1]!.runId as string,
        '--grader-version',
        GRADER_VERSION,
        '--artifact-root',
        w.root,
      ],
      w.deps,
    );
    expect(replayed.code).toBe(0);
    expect(append).not.toHaveBeenCalled();
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it('grades runtime slots without candidates natively, reuses heads and republishes policy', async () => {
    const w = await world(true, true);
    const native = vi.spyOn(replay, 'replayRun');
    const publish = vi.spyOn(policy, 'publishJudgingPolicy');
    const first = await invoke(w.args, w.deps);
    expect(first.code).toBe(0);
    const events = first.lines.slice(1);
    expect(events).toHaveLength(2);
    expect(native).toHaveBeenCalledTimes(2);
    for (const event of events) {
      expect(resultEventSchema.safeParse(event).success).toBe(true);
      expect(event).toMatchObject({
        gradeState: 'not_run',
        gradeRef: {
          runId: event.runId,
          graderVersion: GRADER_VERSION,
          keyHash: template.pack.manifest.keyHash,
          replayIdentity: expect.any(String),
        },
      });
    }
    expect(
      [...w.store.grades.values()].every(
        (g) => g.breakdown.coverage?.gradingStatus === 'needs_judge',
      ),
    ).toBe(true);
    expect(native.mock.calls.every(([deps]) => deps.restoreBase === restoreBaseFromPack)).toBe(
      true,
    );
    expect(w.loadReplay).toHaveBeenCalled();
    const resumed = await invoke(
      [...w.args, '--experiment', first.lines[0]!.experimentId as string],
      w.deps,
    );
    expect(resumed.code).toBe(0);
    expect(resumed.lines.slice(1)).toEqual(events);
    expect(native).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(w.store.grades.size).toBe(2);
    expect(w.port.executeCalls).toBe(2);
    expect(w.close).toHaveBeenCalledTimes(2);
    const before = [...w.store.grades.values()];
    const later = await invoke(
      [
        'replay',
        '--run',
        events[0]!.runId as string,
        '--grader-version',
        GRADER_VERSION,
        '--artifact-root',
        w.root,
      ],
      w.deps,
    );
    expect(later).toMatchObject({
      code: 0,
      lines: [
        {
          result: 'replayed',
          gradeIdentity: (events[0]!.gradeRef as { replayIdentity: string }).replayIdentity,
        },
      ],
    });
    expect([...w.store.grades.values()]).toEqual(before);
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
  });

  it('resumes graded slots under a new empty artifact root without replay, restore or scratch', async () => {
    const w = await world(true, true);
    const first = await invoke(w.args, w.deps);
    expect(first.code).toBe(0);
    const events = first.lines.slice(1);
    const grades = [...w.store.grades.values()];
    const other = tempDir();
    expect(await readdir(other)).toEqual([]);
    const native = vi.spyOn(replay, 'replayRun');
    const scratchUse = vi.spyOn(scratch, 'withScratch');
    const append = vi.spyOn(w.store, 'appendGrade');
    const restoreBase = vi.fn(restoreBaseFromPack);
    w.deps.replay = { restoreBase };
    w.loadReplay.mockClear();
    const resumed = await invoke(
      [
        ...replace(w.args, '--artifact-root', other),
        '--experiment',
        first.lines[0]!.experimentId as string,
      ],
      w.deps,
    );
    expect(resumed).toMatchObject({
      code: 0,
      lines: [expect.objectContaining({ result: 'experiment', created: false }), ...events],
    });
    expect(native).not.toHaveBeenCalled();
    expect(scratchUse).not.toHaveBeenCalled();
    expect(restoreBase).not.toHaveBeenCalled();
    expect(w.loadReplay).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect([...w.store.grades.values()]).toEqual(grades);
    expect(w.port.executeCalls).toBe(2);
    expect(w.close).toHaveBeenCalledTimes(2);
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it('retries native grading only for a resumed slot whose earlier grading refused without a head', async () => {
    const w = await world(true, true);
    const grade = vi.fn(replay.defaultGrade);
    grade.mockImplementationOnce(() => {
      throw new ParserUnavailable();
    });
    w.deps.replay = { grade };
    const first = await invoke(w.args, w.deps);
    expect(first.code).toBe(3);
    const events = first.lines
      .filter((line) => 'schemaVersion' in line)
      .map((line) => resultEventSchema.parse(line));
    expect(events[0]).toMatchObject({ gradeState: 'unavailable', gradeRef: null });
    expect(w.store.grades.size).toBe(1);
    const native = vi.spyOn(replay, 'replayRun');
    grade.mockClear();
    const resumed = await invoke(
      [...w.args, '--experiment', first.lines[0]!.experimentId as string],
      w.deps,
    );
    expect(resumed.code).toBe(0);
    expect(resumed.lines[1]).toMatchObject({
      runId: events[0]!.runId,
      gradeRef: expect.any(Object),
    });
    expect(resumed.lines[2]).toEqual(events[1]);
    expect(native).toHaveBeenCalledOnce();
    expect(grade).toHaveBeenCalledOnce();
    expect(w.store.grades.size).toBe(2);
    expect(w.port.executeCalls).toBe(2);
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'reports a superseding stored head or a per-slot ambiguous-head refusal (supersedes: %s)',
    async (supersedes) => {
      const w = await world(true, true);
      const first = await invoke(w.args, w.deps);
      expect(first.code).toBe(0);
      const pending = [...w.store.grades.values()][0]!;
      const identity = {
        runId: pending.runId,
        graderVersion: pending.graderVersion,
        keyHash: pending.keyHash,
        replayIdentity: pending.replayIdentity,
      };
      const head = { ...identity, replayIdentity: sha256('combined-grade') };
      await w.store.appendGrade({
        ...head,
        grade: { ...pending.breakdown, status: 'graded', score: 1 },
        applyBuild: pending.applyBuild,
        graderBuild: pending.graderBuild,
        supersedes: supersedes ? identity : null,
        artifactRef: null,
      });
      const listGrades = w.store.listGrades.bind(w.store);
      vi.spyOn(w.store, 'listGrades').mockImplementation((id, query) =>
        listGrades(id, { ...query, limit: 1 }),
      );
      const native = vi.spyOn(replay, 'replayRun');
      const scratchUse = vi.spyOn(scratch, 'withScratch');
      const append = vi.spyOn(w.store, 'appendGrade');
      const resumed = await invoke(
        [...w.args, '--experiment', first.lines[0]!.experimentId as string],
        w.deps,
      );
      expect(resumed.code).toBe(supersedes ? 0 : 3);
      expect(resumed.lines[1]).toMatchObject({
        runId: pending.runId,
        gradeState: supersedes ? 'graded' : 'unavailable',
        gradeRef: supersedes ? head : null,
      });
      if (!supersedes)
        expect(resumed.lines[2]).toEqual({
          result: 'refused',
          code: 'grade_head_ambiguous',
          experimentId: first.lines[0]!.experimentId,
          slotId: first.lines[1]!.slotId,
          runId: pending.runId,
        });
      expect(resumed.lines.at(-1)).toEqual(first.lines[2]);
      expect(native).not.toHaveBeenCalled();
      expect(scratchUse).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
      expect(w.store.grades.size).toBe(3);
      expect(w.port.executeCalls).toBe(2);
      expect(w.close).toHaveBeenCalledTimes(2);
      expect(w.judgePort).not.toHaveBeenCalled();
    },
  );

  it('a plan without candidate slots later replays unchanged without appending', async () => {
    const w = await world(false, true);
    w.deps.port = w.port;
    const first = await invoke(w.args, w.deps);
    expect(first.code).toBe(0);
    expect(w.store.grades.size).toBe(2);
    const event = first.lines[1]!;
    const append = vi.spyOn(w.store, 'appendGrade');
    const result = await invoke(
      [
        'replay',
        '--run',
        event.runId as string,
        '--grader-version',
        GRADER_VERSION,
        '--artifact-root',
        w.root,
      ],
      w.deps,
    );
    expect(result.code).toBe(0);
    expect(result.lines[0]!.gradeIdentity).toBe(
      (event.gradeRef as { replayIdentity: string }).replayIdentity,
    );
    expect(append).not.toHaveBeenCalled();
    expect(w.judgePort).not.toHaveBeenCalled();
  });

  it.each(['failed', 'excluded'])('does not grade a %s contestant', async (kind) => {
    const w = await world(true, true);
    const execute = w.port.execute;
    w.port.execute = vi.fn<controller.ObservationPort['execute']>(async (req, opts) => {
      const evidence = await execute(req, opts);
      if (kind === 'failed') evidence.outcome!.exitCode = 1;
      else evidence.observedCliVersion = 'wrong-version';
      return evidence;
    });
    const native = vi.spyOn(replay, 'replayRun');
    const result = await invoke(w.args, w.deps);
    expect(result.code).toBe(0);
    expect(result.lines.slice(1)).toHaveLength(2);
    expect(
      result.lines.slice(1).every((e) => e.gradeState === 'not_run' && e.gradeRef === null),
    ).toBe(true);
    expect(native).not.toHaveBeenCalled();
    expect(w.store.grades.size).toBe(0);
    expect(w.judgePort).not.toHaveBeenCalled();
    expect(w.judges.reserveObservation).not.toHaveBeenCalled();
  });

  it.each(['graded', 'invalid_output', 'unavailable'] as const)(
    'reports native grade state %s and its stored identity',
    async (status) => {
      const w = await world(true, true);
      const grade: Grade = {
        schemaVersion: 1,
        graderVersion: GRADER_VERSION,
        status,
        score: status === 'graded' ? 1 : status === 'invalid_output' ? 0 : null,
        checks: [],
        trapRecall: null,
        precision: { value: null, provisional: true },
        unmatchedClaims: [],
        coverage: null,
        touchedTests: [],
      };
      w.deps.replay = { grade: () => ({ grade, identity: sha256(status) }) };
      const result = await invoke(w.args, w.deps);
      expect(result.code).toBe(0);
      for (const event of result.lines.slice(1)) {
        expect(event.gradeState).toBe(status);
        const ref = event.gradeRef as {
          runId: string;
          graderVersion: string;
          keyHash: string;
          replayIdentity: string;
        };
        expect(
          await w.store.getGrade(ref.runId, ref.graderVersion, ref.keyHash, ref.replayIdentity),
        ).not.toBeNull();
      }
      expect(w.judgePort).not.toHaveBeenCalled();
    },
  );
});
