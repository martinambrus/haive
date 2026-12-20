import './support/benchmark-enforcement-fake.js';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as database from '@haive/database';
import * as moduleDatabase from '@haive/shared/module-db';
import * as dockerContext from '../src/benchmark/docker-context.js';
import type { LivePriceRow } from '@haive/shared';
import type { BenchStoreHandle } from '../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { buildRuntimePlan } from '../src/benchmark/runtime-plan.js';
import type { BenchPlan } from '../src/benchmark/bench-plan.js';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { ROOT_CHECK_LIMITS, RuntimeRootRefusal } from '../src/benchmark/runtime-bind-root.js';
import { BrokerRefusal } from '../src/benchmark/credential-broker.js';
import { isCancellation } from '../src/benchmark/bounded-wait.js';
import { buildCohort } from '../src/benchmark/cohort.js';
import { allowlistIdentity, egressProfile } from '../src/benchmark/egress-profile.js';
import { limitsIdentity } from '../src/benchmark/observation-limits.js';
import { removeTempDirs, tempDir } from './support/benchmark-bench-support.js';
import type { RunRuntimeDeps, RunRuntimeInput } from '../src/benchmark/run-runtime.js';
import {
  image,
  removeRuntimeTemplate,
  runtimeFixture,
} from './support/benchmark-runtime-plan-fixture.js';

let template: RunRuntimeInput;
beforeAll(async () => {
  const f = await runtimeFixture();
  try {
    f.runtime.judge.profile.imageIdentity = image('8');
    const built = await buildRuntimePlan(f.pack, f.input, f.runtime, f.vendorDir);
    template = {
      admission: {
        process: built.plan.cohort.process,
        inventory: {
          executionMode: 'source',
          worker: 'a'.repeat(64),
          libraries: 'b'.repeat(64),
          module: 'c'.repeat(64),
        },
      },
      plan: built.plan,
      planHash: built.planHash,
      artifacts: {
        root: '/synthetic/artifacts',
        packLocation: () => ({ anchor: '/', rel: 'pack' }),
      },
      registryDir: '/synthetic/registry',
      vendorDir: '/synthetic/vendor',
    };
  } finally {
    await rm(f.vendorDir, { recursive: true, force: true });
  }
});
afterAll(removeRuntimeTemplate);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  removeTempDirs();
});

function world(edit?: (plan: BenchPlan) => void) {
  vi.stubEnv('HAIVE_INSTALL_ID', 'live_test');
  const plan = structuredClone(template.plan);
  edit?.(plan);
  const input = { ...template, plan, planHash: sha256(canonicalJson(plan)) };
  const pricingClose = vi.fn(async () => {});
  const moduleClose = vi.fn(async () => {});
  const db = { marker: 'application-pricing', $client: { end: pricingClose } } as never;
  const judges = { getAdmissionLedger: vi.fn(async () => []) };
  const stores = {
    store: { getPack: vi.fn(async () => null) },
    judges,
    getAdmissionLedger: judges.getAdmissionLedger,
    close: moduleClose,
  } as unknown as BenchStoreHandle;
  const openPricing = vi.fn(async () => ({ db, close: pricingClose }));
  const openStore = vi.fn(async () => stores);
  const docker = vi.fn(async (args: string[]) => ({
    exitCode: 0,
    stdout: args.find((arg) => arg.startsWith('sha256:'))! + '\n',
    stderr: '',
    timedOut: false,
  }));
  const selectDocker = vi.fn(async () => docker);
  const checkArtifactRoot = vi.fn(async () => {});
  const broker = {
    check: vi.fn(async (_ref: string) => ({}) as never),
    acquire: vi.fn(),
    finish: vi.fn(),
  };
  const rows = vi.fn(
    async (_db: unknown, provider: string, modelKey: string): Promise<LivePriceRow[]> => [
      {
        id: 'synthetic-row',
        provider: provider as LivePriceRow['provider'],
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
  );
  const gate = vi.fn(async () => ({ autoUpdateEnabled: false, preferredFeed: null }));
  const raw = {
    preflight: vi.fn(async () => ({ ok: true as const })),
    prove: vi.fn(),
    execute: vi.fn((_req?: unknown, _opts?: unknown): Promise<never> =>
      Promise.resolve(undefined as never),
    ),
  };
  const contestant = vi.fn(
    async (_input: Parameters<NonNullable<RunRuntimeDeps['contestant']>>[0]) => raw,
  );
  const judge = vi.fn((_input: Parameters<NonNullable<RunRuntimeDeps['judge']>>[0]) => raw);
  const deps: RunRuntimeDeps = {
    openPricing,
    openStore,
    selectDocker,
    checkArtifactRoot,
    broker,
    pricing: { loadLivePrices: rows, loadFeedGate: gate },
    contestant,
    judge,
  };
  return {
    input,
    deps,
    db,
    pricingClose,
    moduleClose,
    openPricing,
    openStore,
    docker,
    selectDocker,
    checkArtifactRoot,
    broker,
    rows,
    gate,
    raw,
    contestant,
    judge,
  };
}
async function open(w: ReturnType<typeof world>) {
  return (await import('../src/benchmark/run-runtime.js')).openRunRuntime(w.input, w.deps);
}

describe('lazy command runtime', () => {
  it.each(['typed', 'unexpected', 'unrelated_abort', 'reason', 'node'] as const)(
    'T871-review-3 runtime refusal preserves concurrent %s error',
    async (kind) => {
      const w = world();
      const controller = new AbortController();
      w.input.signal = controller.signal;
      const runtime = await open(w);
      const error =
        kind === 'typed'
          ? new (await import('../src/benchmark/run-runtime.js')).RunRuntimeRefusal(
              'image_missing',
              'judge',
            )
          : kind === 'unrelated_abort'
            ? new DOMException('private-abort', 'AbortError')
            : new Error('private-independent');
      w.judge.mockImplementationOnce(() => {
        controller.abort();
        if (kind === 'reason') throw controller.signal.reason;
        if (kind === 'node')
          throw Object.assign(new Error('private-node', { cause: controller.signal.reason }), {
            name: 'AbortError',
          });
        throw error;
      });
      const result = await runtime.judgePort(randomUUID()).catch((e: unknown) => e);
      if (kind === 'reason' || kind === 'node') expect(result).toBe(controller.signal.reason);
      else
        expect(result).toMatchObject({
          code: kind === 'typed' ? 'image_missing' : 'port_construction_failed',
        });
      await runtime.close();
      expect(w.moduleClose).toHaveBeenCalledOnce();
      expect(w.pricingClose).toHaveBeenCalledOnce();
    },
  );

  it.each(['contestant', 'judge'] as const)(
    'T871-review-3 interrupts inner %s preflight and tracks abandoned work',
    async (role) => {
      const w = world();
      const controller = new AbortController();
      w.input.signal = controller.signal;
      w.deps.closeMs = 7;
      const runtime = await open(w);
      const judge = await runtime.judgePort(randomUUID());
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => (unblock = resolve));
      w.raw.preflight.mockImplementationOnce(async () => {
        entered();
        await blocked;
        return { ok: true };
      });
      vi.useFakeTimers();
      const pending =
        role === 'contestant'
          ? runtime.port.preflight({
              accountRef: w.input.plan.providerRef,
              experiment: { cohort: w.input.plan.cohort },
            } as never)
          : judge.preflight({
              profile: w.input.plan.runtime!.judge.profile,
              repeatIndex: 0,
              observationId: null,
            });
      let settled = false;
      void pending.then(() => (settled = true));
      await started;
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      const promptly = settled;
      const closing = runtime.close();
      const closed = closing.then(
        () => 'closed',
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(1);
      const waited = w.moduleClose.mock.calls.length === 0;
      await vi.advanceTimersByTimeAsync(6);
      const bounded = await closed;
      unblock();
      await pending;
      expect(promptly).toBe(true);
      expect(waited).toBe(true);
      expect(bounded).toMatchObject({ code: 'cleanup_unverified' });
      expect(w.raw.execute).not.toHaveBeenCalled();
      expect(w.broker.acquire).not.toHaveBeenCalled();
      expect(w.moduleClose).toHaveBeenCalledOnce();
      expect(w.pricingClose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['contestant', 'broker'],
    ['contestant', 'price'],
    ['judge', 'broker'],
    ['judge', 'price'],
  ] as const)(
    'T871-review-2 interrupts %s preflight during a hung %s check',
    async (role, stage) => {
      const w = world();
      const controller = new AbortController();
      Object.assign(w.input, { signal: controller.signal });
      const runtime = await open(w);
      const judge = await runtime.judgePort(randomUUID());
      vi.useFakeTimers();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => (entered = resolve));
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => (unblock = resolve));
      if (stage === 'broker')
        w.broker.check.mockImplementationOnce(async () => {
          entered();
          await blocked;
          return {} as never;
        });
      else {
        const rows = w.rows.getMockImplementation()!;
        w.rows.mockImplementationOnce(async (...args) => {
          entered();
          await blocked;
          return rows(...args);
        });
      }
      const pending =
        role === 'contestant'
          ? runtime.port.preflight({
              accountRef: w.input.plan.providerRef,
              experiment: { cohort: w.input.plan.cohort },
            } as never)
          : judge.preflight({
              profile: w.input.plan.runtime!.judge.profile,
              repeatIndex: 0,
              observationId: null,
            });
      let settled = false;
      void pending.then(() => (settled = true));
      await started;
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      const promptly = settled;
      unblock();
      try {
        expect(await pending).toEqual({ ok: true });
        expect(promptly).toBe(true);
        expect(w.raw.preflight).not.toHaveBeenCalled();
      } finally {
        await runtime.close();
      }
      expect(w.moduleClose).toHaveBeenCalledOnce();
      expect(w.pricingClose).toHaveBeenCalledOnce();
    },
  );

  it('T871-4 preserves root-probe cleanup failure when startup is aborted', async () => {
    const w = world();
    const controller = new AbortController();
    Object.assign(w.input, { signal: controller.signal });
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    w.deps.checkArtifactRoot = async ({ signal }) => {
      entered();
      await new Promise<void>((resolve) =>
        signal!.addEventListener('abort', () => resolve(), { once: true }),
      );
      throw new RuntimeRootRefusal('cleanup_unverified');
    };
    const opening = open(w);
    await reached;
    controller.abort();
    await expect(opening).rejects.toMatchObject({
      name: 'AbortError',
      cleanupCode: 'cleanup_unverified',
    });
    expect(w.moduleClose).toHaveBeenCalledOnce();
    expect(w.pricingClose).toHaveBeenCalledOnce();
    expect(w.contestant).not.toHaveBeenCalled();
  });

  it.each([
    'preaborted',
    'pricing',
    'module',
    'docker_selection',
    'image_inspect',
    'root',
    'broker',
    'prices',
    'contestant',
  ] as const)('T871-4 closes partial runtime on abort during %s', async (stage) => {
    const w = world();
    const controller = new AbortController();
    Object.assign(w.input, { signal: controller.signal });
    if (stage === 'preaborted') controller.abort();
    if (stage === 'pricing')
      w.openPricing.mockImplementationOnce(async () => {
        controller.abort();
        return { db: w.db, close: w.pricingClose };
      });
    if (stage === 'module') {
      const handle = await w.openStore();
      w.openStore.mockClear();
      w.openStore.mockImplementationOnce(async () => {
        controller.abort();
        return handle;
      });
    }
    if (stage === 'docker_selection')
      w.selectDocker.mockImplementationOnce(async () => {
        controller.abort();
        return w.docker;
      });
    if (stage === 'image_inspect')
      w.docker.mockImplementationOnce(async () => {
        controller.abort();
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      });
    if (stage === 'root')
      w.checkArtifactRoot.mockImplementationOnce(async () => {
        controller.abort();
      });
    if (stage === 'broker')
      w.broker.check.mockImplementationOnce(async () => {
        controller.abort();
        return {} as never;
      });
    if (stage === 'prices')
      w.rows.mockImplementationOnce(async () => {
        controller.abort();
        return [];
      });
    if (stage === 'contestant')
      w.contestant.mockImplementationOnce(async () => {
        controller.abort();
        return w.raw;
      });
    const result = await open(w).then(
      async (runtime) => {
        await runtime.close();
        return runtime;
      },
      (error: unknown) => error,
    );
    expect(result).toMatchObject({ name: 'AbortError' });
    expect(isCancellation(result, controller.signal)).toBe(true);
    expect(w.pricingClose).toHaveBeenCalledTimes(stage === 'preaborted' ? 0 : 1);
    expect(w.moduleClose).toHaveBeenCalledTimes(['preaborted', 'pricing'].includes(stage) ? 0 : 1);
    expect(w.raw.execute).not.toHaveBeenCalled();
  });

  it('T871-4 aborts a blocked module open promptly and closes its late handle', async () => {
    const w = world();
    const controller = new AbortController();
    Object.assign(w.input, { signal: controller.signal });
    const handle = await w.openStore();
    let resolve!: (value: BenchStoreHandle) => void;
    let entered!: () => void;
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    w.openStore.mockImplementationOnce(() => {
      entered();
      return new Promise((r) => {
        resolve = r;
      });
    });
    vi.useFakeTimers();
    const opening = open(w);
    await reached;
    controller.abort();
    const outcome = opening.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    void outcome.then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
    expect(await outcome).toMatchObject({ name: 'AbortError' });
    expect(w.pricingClose).toHaveBeenCalledOnce();
    resolve(handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.moduleClose).toHaveBeenCalledOnce();
    expect(w.selectDocker).not.toHaveBeenCalled();
  });

  it('T871-fix-2 lets the ports handle a post-open abort and still refuses closed access', async () => {
    const w = world();
    const controller = new AbortController();
    Object.assign(w.input, { signal: controller.signal });
    const release = vi.fn(async () => {});
    w.raw.prove.mockImplementation(async (_req, opts) => {
      expect(opts.signal.aborted).toBe(true);
      return { ok: true, proof: { release } };
    });
    w.raw.execute.mockImplementation(async (_req, opts) => {
      (opts as { signal: AbortSignal }).signal.throwIfAborted();
      throw new Error('abort not forwarded');
    });
    const r = await open(w);
    const experimentId = randomUUID();
    const request = {
      accountRef: w.input.plan.providerRef,
      experiment: { id: experimentId, cohort: w.input.plan.cohort },
    } as never;
    controller.abort();
    const judge = await r.judgePort(experimentId);
    expect(await r.port.preflight(request)).toEqual({ ok: true });
    expect(
      await judge.preflight({
        profile: w.input.plan.runtime!.judge.profile,
        repeatIndex: 0,
        observationId: null,
      }),
    ).toEqual({ ok: true });
    await r.port.prove!(request, {});
    await judge.prove!(request, {});
    await expect(r.port.execute(request, {})).rejects.toBe(controller.signal.reason);
    await expect(judge.execute(request, {})).rejects.toBe(controller.signal.reason);
    await r.close();
    expect(release).toHaveBeenCalledTimes(2);
    expect(w.moduleClose).toHaveBeenCalledOnce();
    expect(w.pricingClose).toHaveBeenCalledOnce();
    await expect(r.judgePort(experimentId)).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(r.port.preflight(request)).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(r.port.prove!(request, {})).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(r.port.execute(request, {})).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(judge.preflight(request)).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(judge.prove!(request, {})).rejects.toMatchObject({ code: 'runtime_closed' });
    await expect(judge.execute(request, {})).rejects.toMatchObject({ code: 'runtime_closed' });
  });

  it('pins the closed run runtime refusal codes', async () => {
    const { RUN_RUNTIME_CODES } = await import('../src/benchmark/run-runtime.js');
    expect([...RUN_RUNTIME_CODES]).toEqual([
      'runtime_mismatch',
      'database_unavailable',
      'docker_unavailable',
      'image_missing',
      'artifact_root_unavailable',
      'preflight_refused',
      'prices_unavailable',
      'envelope_invalid',
      'port_construction_failed',
      'runtime_closed',
      'cleanup_unverified',
    ]);
  });

  it('only adds an inert opener to production dependencies', () => {
    const deps = productionBenchDeps();
    expect(typeof deps.openRunRuntime).toBe('function');
    expect(deps.port).toBeUndefined();
  });

  it('retains the typed pricing db, both stores and a per-experiment judge factory until close', async () => {
    const w = world();
    expect(w.openPricing).not.toHaveBeenCalled();
    const r = await open(w);
    expect(r.pricing.db).toBe(w.db);
    expect(r.judges).toBeDefined();
    expect(r.store).toBeDefined();
    expect(w.openStore).toHaveBeenCalledWith(w.db);
    expect(w.pricingClose).not.toHaveBeenCalled();
    const experimentId = randomUUID();
    await r.judgePort(experimentId);
    expect(w.judge.mock.calls[0]![0]).toMatchObject({ experimentId });
    await Promise.all([r.close(), r.close()]);
    await r.close();
    expect(w.moduleClose).toHaveBeenCalledTimes(1);
    expect(w.pricingClose).toHaveBeenCalledTimes(1);
    await expect(r.judgePort(experimentId)).rejects.toThrow('runtime_closed');
  });

  it('composes the actual production factories over the same guarded Docker, broker and pricing handle', async () => {
    const w = world();
    delete w.deps.contestant;
    delete w.deps.judge;
    const r = await open(w);
    const experimentId = randomUUID();
    const request = {
      accountRef: w.input.plan.providerRef,
      experiment: { id: experimentId, cohort: w.input.plan.cohort },
    } as never;
    expect(await r.port.preflight(request)).toEqual({ ok: true });
    const judge = await r.judgePort(experimentId);
    expect(
      await judge.preflight({
        profile: w.input.plan.runtime!.judge.profile,
        repeatIndex: 0,
        observationId: null,
      }),
    ).toEqual({ ok: true });
    expect(
      w.docker.mock.calls.every(([args]) => args[0] === 'image' && args[1] === 'inspect'),
    ).toBe(true);
    expect(w.broker.acquire).not.toHaveBeenCalled();
    await r.close();
  });

  it('binds contestant and each judge role to their approved price row', async () => {
    const w = world();
    const base = w.rows.getMockImplementation()!;
    let n = 0;
    w.rows.mockImplementation(async (...args) =>
      (await base(...args)).map((row) => ({ ...row, id: 'approved-' + ++n })),
    );
    const r = await open(w);
    const contestantPricing = w.contestant.mock.calls[0]![0].pricing!;
    const contestant = w.input.plan.runtime!.contestant;
    expect(
      (await contestantPricing.chosen(contestant.provider.name, contestant.provider.model!))?.id,
    ).toBe('approved-1');
    await r.judgePort(randomUUID());
    const lookup = w.judge.mock.calls[0]![0].priceLookup!;
    w.rows.mockResolvedValue([]);
    const profile = w.input.plan.runtime!.judge.profile;
    for (const [kind, id] of [
      ['calibration', 'approved-2'],
      ['candidate', 'approved-3'],
    ] as const) {
      const slot = w.input.plan.judgeSlots!.find((s) => s.kind === kind)!;
      expect(
        (await lookup(profile.adapter, profile.servedModel, { slotId: slot.id } as never))?.id,
      ).toBe(id);
      expect(
        await lookup(profile.adapter, 'rerouted-model', { slotId: slot.id } as never),
      ).toBeNull();
    }
    expect(
      await lookup(profile.adapter, profile.servedModel, { slotId: 'unknown-slot' } as never),
    ).toBeNull();
    expect(w.rows).toHaveBeenCalledTimes(3);
    await r.close();
  });

  it.each(['pricing', 'module', 'docker', 'image', 'contestant', 'judge'] as const)(
    '%s construction failure closes every prior handle once and sanitizes errors',
    async (stage) => {
      const w = world();
      const error = new Error('/private/value must never escape');
      if (stage === 'pricing') w.openPricing.mockRejectedValueOnce(error);
      if (stage === 'module') w.openStore.mockRejectedValueOnce(error);
      if (stage === 'docker') w.selectDocker.mockRejectedValueOnce(error);
      if (stage === 'image') w.docker.mockRejectedValueOnce(error);
      if (stage === 'contestant') w.contestant.mockRejectedValueOnce(error);
      if (stage === 'judge')
        w.judge.mockImplementationOnce(() => {
          throw error;
        });
      if (stage === 'judge') {
        const r = await open(w);
        await expect(r.judgePort(randomUUID())).rejects.toThrow('port_construction_failed');
        await r.close();
      } else {
        const e = await open(w).catch((e: unknown) => e);
        expect(e).toMatchObject({
          code: expect.stringMatching(
            /^(database_unavailable|docker_unavailable|image_missing|port_construction_failed)$/,
          ),
        });
        expect((e as Error).message).not.toContain('/private/');
      }
      expect(w.pricingClose).toHaveBeenCalledTimes(stage === 'pricing' ? 0 : 1);
      expect(w.moduleClose).toHaveBeenCalledTimes(['pricing', 'module'].includes(stage) ? 0 : 1);
      expect(w.raw.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['image', 'price', 'account', 'judge'] as const)(
    'preserves the primary %s refusal when cleanup also fails',
    async (stage) => {
      const w = world();
      w.moduleClose.mockRejectedValue(new Error('/private/cleanup'));
      if (stage === 'image')
        w.docker.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: '', timedOut: false });
      if (stage === 'price') w.rows.mockResolvedValue([]);
      if (stage === 'account') w.broker.check.mockRejectedValue(new BrokerRefusal('ref_unknown'));
      if (stage === 'judge')
        w.judge.mockImplementationOnce(() => {
          throw new Error('/private/judge');
        });
      const expected = {
        image: { code: 'image_missing', detail: 'gateway' },
        price: { code: 'prices_unavailable', detail: 'contestant' },
        account: { code: 'preflight_refused', detail: 'ref_unknown' },
        judge: { code: 'port_construction_failed' },
      }[stage];
      const r = stage === 'judge' ? await open(w) : undefined;
      const error = await (r ? r.judgePort(randomUUID()) : open(w)).catch((e: unknown) => e);
      expect(error).toMatchObject({ ...expected, cleanupCode: 'cleanup_unverified' });
      expect((error as Error).message).toBe(expected.code);
      if (r) await expect(r.close()).rejects.toMatchObject({ code: 'cleanup_unverified' });
      expect(w.moduleClose).toHaveBeenCalledTimes(1);
      expect(w.pricingClose).toHaveBeenCalledTimes(1);
    },
  );

  it('uses one process environment for pricing, module storage, Docker and ports', async () => {
    const w = world();
    const url = 'postgres://synthetic:synthetic@127.0.0.1:65432/command_only';
    vi.stubEnv('DATABASE_URL', url);
    vi.stubEnv('HAIVE_INSTALL_ID', 'command_test');
    const input: RunRuntimeInput = {
      ...w.input,
      // @ts-expect-error The command environment cannot be overridden by runtime input.
      env: {
        DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:65433/other_install',
        HAIVE_INSTALL_ID: 'other_test',
      },
    };
    const create = vi.spyOn(database, 'createDatabase').mockReturnValue(w.db);
    const moduleEnvironments: Array<{ url: string | undefined; name: string }> = [];
    const moduleOpen = vi
      .spyOn(moduleDatabase, 'openModuleDatabase')
      .mockImplementation(async (_db, moduleId) => {
        moduleEnvironments.push({
          url: process.env.DATABASE_URL,
          name: moduleDatabase.moduleDatabaseName(moduleId),
        });
        return { sql: {} as never, withSchemaLock: vi.fn(), close: w.moduleClose };
      });
    const select = vi.spyOn(dockerContext, 'productionDockerPort').mockResolvedValue(w.docker);
    delete w.deps.openPricing;
    delete w.deps.openStore;
    delete w.deps.selectDocker;
    const { openRunRuntime } = await import('../src/benchmark/run-runtime.js');
    const r = await openRunRuntime(input, w.deps);
    try {
      expect(create).toHaveBeenCalledExactlyOnceWith(url);
      expect(moduleOpen).toHaveBeenCalledExactlyOnceWith(w.db, 'benchmarks', {
        createIfMissing: false,
      });
      expect(moduleEnvironments).toEqual([{ url, name: 'command_test_module_benchmarks' }]);
      expect(select).toHaveBeenCalledExactlyOnceWith({ env: process.env });
      expect(w.checkArtifactRoot).toHaveBeenCalledWith(
        expect.objectContaining({ liveInstallId: 'command_test' }),
      );
      expect(w.contestant.mock.calls[0]![0].env).toBe(process.env);
      await r.judgePort(randomUUID());
      expect(w.judge.mock.calls[0]![0].liveInstallId).toBe('command_test');
    } finally {
      await r.close();
    }
    expect(w.moduleClose).toHaveBeenCalledTimes(1);
    expect(w.pricingClose).toHaveBeenCalledExactlyOnceWith({ timeout: 5 });
    expect(w.broker.acquire).not.toHaveBeenCalled();
    expect(w.raw.execute).not.toHaveBeenCalled();
  });

  it('refuses a missing process database URL before opening any handle', async () => {
    const w = world();
    vi.stubEnv('DATABASE_URL', undefined);
    Object.assign(w.input, {
      env: { DATABASE_URL: 'postgres://synthetic:synthetic@127.0.0.1:65432/other_install' },
    });
    const create = vi.spyOn(database, 'createDatabase').mockReturnValue(w.db);
    delete w.deps.openPricing;
    const result = await open(w).then(
      async (runtime) => {
        await runtime.close();
        return runtime;
      },
      (error: unknown) => error,
    );
    expect(result).toMatchObject({ code: 'database_unavailable' });
    expect(create).not.toHaveBeenCalled();
    expect(w.openStore).not.toHaveBeenCalled();
    expect(w.selectDocker).not.toHaveBeenCalled();
    expect(w.pricingClose).not.toHaveBeenCalled();
    expect(w.raw.execute).not.toHaveBeenCalled();
  });

  it('bounds close and still closes pricing when module close hangs', async () => {
    const w = world();
    w.deps.closeMs = 7;
    w.moduleClose.mockImplementation(() => new Promise(() => {}));
    const r = await open(w);
    vi.useFakeTimers();
    const closing = r.close();
    const verdict = expect(closing).rejects.toMatchObject({ code: 'cleanup_unverified' });
    await vi.advanceTimersByTimeAsync(15);
    await verdict;
    expect(w.pricingClose).toHaveBeenCalledTimes(1);
  });

  it('releases outstanding proofs once without changing their identity at execute', async () => {
    const w = world();
    const release = vi.fn(async () => {});
    const proof = { release };
    w.raw.prove.mockResolvedValue({ ok: true, proof });
    const r = await open(w);
    const held = await r.port.prove!({} as never, {});
    expect(held).toMatchObject({ ok: true, proof });
    await r.port.execute({} as never, { proof });
    expect(w.raw.execute.mock.calls[0]![1]).toMatchObject({ proof });
    await r.close();
    await proof.release();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('closes a module handle that resolves after its opening deadline', async () => {
    const w = world();
    w.deps.openMs = 7;
    let resolve!: (value: BenchStoreHandle) => void;
    const moduleHandle = await w.openStore();
    w.openStore.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    vi.useFakeTimers();
    const opening = open(w);
    const verdict = expect(opening).rejects.toMatchObject({ code: 'database_unavailable' });
    await vi.advanceTimersByTimeAsync(15);
    await verdict;
    expect(w.pricingClose).toHaveBeenCalledTimes(1);
    resolve(moduleHandle);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.moduleClose).toHaveBeenCalledTimes(1);
  });

  const keys = [
    'gateway',
    'sandbox',
    'retrieval',
    'helper',
    'postgres',
    'redis',
    'verifier',
    'judge',
  ] as const;
  for (const key of keys) {
    it.each(['missing', 'mismatch'] as const)(
      `${key} image %s refuses locally before port construction`,
      async (kind) => {
        const w = world();
        const expected =
          key === 'verifier'
            ? w.input.plan.cohort.images.verifier
            : key === 'judge'
              ? w.input.plan.runtime!.judge.profile.imageIdentity
              : w.input.plan.runtime!.images[key];
        w.docker.mockImplementation(async (args) => ({
          exitCode: args.at(-1) === expected && kind === 'missing' ? 1 : 0,
          stdout: args.at(-1) === expected && kind === 'mismatch' ? image('9') : args.at(-1)!,
          stderr: '',
          timedOut: false,
        }));
        await expect(open(w)).rejects.toMatchObject({ code: 'image_missing', detail: key });
        expect(w.contestant).not.toHaveBeenCalled();
        expect(w.pricingClose).toHaveBeenCalledTimes(1);
        expect(
          w.docker.mock.calls.every(([args]) => args[0] === 'image' && args[1] === 'inspect'),
        ).toBe(true);
      },
    );
  }

  it('refuses a cohort retrieval pin that differs from the runtime image', async () => {
    const w = world((p) => {
      p.cohort.images.retrieval = image('9');
    });
    await expect(open(w)).rejects.toMatchObject({ code: 'runtime_mismatch' });
    expect(w.raw.execute).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    'rechecks Gemini helper reservations at open with %i helpers',
    async (helperCount) => {
      const w = world((p) => {
        const runtime = p.runtime!;
        runtime.transport = 'gemini';
        runtime.limits.helperCount = helperCount;
        p.cohort.implementation.limitsHash = limitsIdentity(runtime.limits).hash;
        p.cohort.transport.egressHash = allowlistIdentity(
          egressProfile(runtime.transport),
          runtime.images.gateway,
        ).hash;
        p.cohortHash = buildCohort(p.cohort).hash;
      });
      if (helperCount === 0) {
        const result = await open(w).then(
          async (runtime) => {
            await runtime.close();
            return runtime;
          },
          (error: unknown) => error,
        );
        expect(result).toMatchObject({ code: 'runtime_mismatch', message: 'runtime_mismatch' });
        expect(w.openPricing).not.toHaveBeenCalled();
        expect(w.openStore).not.toHaveBeenCalled();
        expect(w.selectDocker).not.toHaveBeenCalled();
        expect(w.contestant).not.toHaveBeenCalled();
        expect(w.judge).not.toHaveBeenCalled();
        expect(w.raw.execute).not.toHaveBeenCalled();
      } else {
        const runtime = await open(w);
        await runtime.close();
        expect(w.openPricing).toHaveBeenCalledTimes(1);
        expect(w.moduleClose).toHaveBeenCalledTimes(1);
        expect(w.pricingClose).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'missing %s price refuses before execution',
    async (role) => {
      const w = world();
      expect(w.input.plan.admission.aggregate.usd).not.toBeNull();
      if (role === 'contestant') w.rows.mockResolvedValue([]);
      else {
        const base = w.rows.getMockImplementation()!;
        let judgeReads = 0;
        w.rows.mockImplementation(async (db, provider, model) => {
          if (
            model === w.input.plan.runtime!.judge.profile.servedModel.toLowerCase() &&
            ++judgeReads === (role === 'calibration' ? 1 : 2)
          )
            return [];
          return base(db, provider, model);
        });
      }
      await expect(open(w)).rejects.toMatchObject({ code: 'prices_unavailable', detail: role });
      expect(w.contestant).not.toHaveBeenCalled();
      expect(w.judge).not.toHaveBeenCalled();
      expect(w.moduleClose).toHaveBeenCalledTimes(1);
      expect(w.pricingClose).toHaveBeenCalledTimes(1);
      expect(w.raw.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'finite %s pricing is checked again before send',
    async (role) => {
      const w = world();
      const r = await open(w);
      w.rows.mockResolvedValue([]);
      expect(await r.pricing.check(role)).toEqual({ ok: false, code: 'prices_unavailable' });
      expect(await r.port.preflight({} as never)).toEqual({
        ok: false,
        code: 'prices_unavailable',
        role: 'contestant',
      });
      const judge = await r.judgePort(randomUUID());
      expect(await judge.preflight({} as never)).toEqual({
        ok: false,
        code: 'prices_unavailable',
        role: 'contestant',
      });
      expect(w.raw.preflight).not.toHaveBeenCalled();
      expect(w.raw.execute).not.toHaveBeenCalled();
      await r.close();
    },
  );

  it('an actual empty registry refuses without acquiring or reading any credential', async () => {
    const w = world((p) => {
      p.providerRef = 'cred_abcdefgh';
      p.runtime!.judge.profile.credentialRef = 'cred_ijklmnop';
    });
    w.input.registryDir = tempDir('bench-empty-registry-');
    await writeFile(
      `${w.input.registryDir}/registry.json`,
      JSON.stringify({ version: 1, entries: {} }),
      { mode: 0o600 },
    );
    delete w.deps.broker;
    await expect(open(w)).rejects.toMatchObject({
      code: 'preflight_refused',
      detail: 'ref_unknown',
    });
    expect(w.contestant).not.toHaveBeenCalled();
    expect(w.judge).not.toHaveBeenCalled();
    expect(w.moduleClose).toHaveBeenCalledTimes(1);
    expect(w.pricingClose).toHaveBeenCalledTimes(1);
    expect(w.raw.execute).not.toHaveBeenCalled();
  });

  it.each(['contestant', 'calibration', 'candidate'] as const)(
    'refuses an inadequate %s USD envelope',
    async (role) => {
      const w = world((p) => {
        p.runtime!.admission[`${role}Envelope`].usd = 0.0000001;
        if (role === 'contestant') p.admission.contestantEnvelope.usd = 0.0000001;
      });
      await expect(open(w)).rejects.toMatchObject({ code: 'envelope_invalid', detail: role });
      expect(w.raw.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['contestant', 'judge'] as const)(
    'empty %s account refuses with broker detail, without a child send',
    async (role) => {
      const w = world();
      w.broker.check.mockImplementation(async (ref) => {
        if (
          ref ===
          (role === 'contestant'
            ? w.input.plan.providerRef
            : w.input.plan.runtime!.judge.profile.credentialRef)
        )
          throw new BrokerRefusal('ref_unknown');
        return {} as never;
      });
      await expect(open(w)).rejects.toMatchObject({
        code: 'preflight_refused',
        detail: 'ref_unknown',
      });
      expect(w.contestant).not.toHaveBeenCalled();
      expect(w.judge).not.toHaveBeenCalled();
      expect(w.moduleClose).toHaveBeenCalledTimes(1);
      expect(w.pricingClose).toHaveBeenCalledTimes(1);
      expect(w.broker.acquire).not.toHaveBeenCalled();
      expect(w.raw.execute).not.toHaveBeenCalled();
    },
  );

  it('refuses an artifact root the daemon cannot see and closes both handles', async () => {
    const w = world();
    w.checkArtifactRoot.mockRejectedValueOnce(new Error('/unshared/path'));
    await expect(open(w)).rejects.toMatchObject({ code: 'artifact_root_unavailable' });
    expect(w.raw.execute).not.toHaveBeenCalled();
    expect(w.moduleClose).toHaveBeenCalledTimes(1);
    expect(w.pricingClose).toHaveBeenCalledTimes(1);
  });
});

it('T871-F2-3 caps the root check even when the injected opening timeout is larger', async () => {
  const w = world();
  w.deps.openMs = 1_000_000;
  w.deps.closeMs = 7;
  const entered = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  w.deps.checkArtifactRoot = async (input) => {
    signal = input.signal;
    entered.resolve();
    await new Promise<void>(() => {});
  };
  vi.useFakeTimers();
  let settled = false;
  const opening = open(w).catch((error: unknown) => {
    settled = true;
    return error;
  });
  await entered.promise;
  const bound =
    ROOT_CHECK_LIMITS.totalMs +
    2 * ROOT_CHECK_LIMITS.cleanup.totalMs +
    ROOT_CHECK_LIMITS.commandTimeoutMs;
  await vi.advanceTimersByTimeAsync(bound - 1);
  expect(settled).toBe(false);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(7);
  expect(settled).toBe(true);
  expect(await opening).toMatchObject({
    code: 'artifact_root_unavailable',
    cleanupCode: 'cleanup_unverified',
  });
  expect(w.moduleClose).toHaveBeenCalledTimes(1);
  expect(w.pricingClose).toHaveBeenCalledTimes(1);
  expect(w.contestant).not.toHaveBeenCalled();
});
