import path from 'node:path';
import type { LivePriceRow } from '@haive/shared';
import { readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHILD_READY_KIND,
  CHILD_RESULT_KIND,
  type RunFrame,
} from '../src/benchmark/child-protocol.js';
import { createRunPricing } from '../src/benchmark/run-pricing.js';
import { createJudgePort } from '../src/benchmark/judge-port.js';
import { verifyJudgeCleanup, verifyJudgeIsolation } from '../src/benchmark/judge-evidence.js';
import { ownedContainerName, ownershipLabels } from '../src/benchmark/resource-owner.js';
import {
  buildProductionJudgeOptions,
  createProductionJudgePort,
} from '../src/benchmark/production-judge-port.js';
import type { ObservationStores } from '../src/benchmark/observation-stores.js';
import type { startObservationStores } from '../src/benchmark/observation-stores-production.js';
import type { spawnAndCollect } from '../src/sandbox/docker-runner.js';
import { removeTempDirs } from './support/benchmark-bench-support.js';
import {
  drive,
  executedFrame,
  hex,
  judgeWorld,
  late,
  reached,
  settled,
} from './support/benchmark-judge-port-support.js';

import { COHORT_RECIPE, COHORT_RECIPE_HASH } from '../src/benchmark/cohort-inventory.js';
const childRuntime = {
  process: { node: '26.0.0', platform: 'linux', arch: 'x64' },
  inventory: {
    executionMode: 'source' as const,
    worker: 'a'.repeat(64),
    libraries: 'b'.repeat(64),
    module: 'c'.repeat(64),
  },
};
const images = { postgres: `sha256:${hex(32)}`, redis: `sha256:${hex(32)}` };

function world(
  mode: 'ok' | 'hang' | 'no-ready' | 'refused' | 'failed' = 'ok',
  over: Parameters<typeof judgeWorld>[0] = {},
) {
  const w = judgeWorld(over);
  const calls: Parameters<typeof spawnAndCollect>[] = [];
  const frames: RunFrame[] = [];
  const close = vi.fn(async () => {
    w.events.push('stores.close');
  });
  const stores: ObservationStores = {
    postgres: { id: hex(32), name: 'private-pg' },
    provisionRetrieval: vi.fn(),
    child: {
      databaseUrl: 'postgres://private_role:private_pass@127.0.0.1:55432/private_db',
      redisUrl: 'redis://:private_pass@127.0.0.1:56379',
      launch: {
        db: { database: 'private_db', role: 'private_role', nonce: 'a', startedAt: 'b' },
        redis: { nonce: 'c', runId: 'd', forbiddenPorts: [6379] },
      },
      endpoints: {
        database: { forbidden: [{ host: '127.0.0.1', port: 5432 }], resolve: async () => [] },
        redis: { forbidden: [{ host: '127.0.0.1', port: 6379 }], resolve: async () => [] },
      },
    },
    close,
  };
  const start = vi.fn<typeof startObservationStores>(async () => {
    w.events.push('stores.start');
    return stores;
  });
  const collect: typeof spawnAndCollect = (cmd, args, opts) => {
    calls.push([cmd, args, opts]);
    w.events.push('child.launch');
    const env = opts.supervision!.commandEnv!;
    return new Promise((resolve, reject) => {
      const finish = () =>
        resolve({
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        });
      opts.signal?.addEventListener(
        'abort',
        () => {
          w.events.push('child.abort');
          finish();
        },
        { once: true },
      );
      opts.onStdinWritable?.({
        write: (line: string) => {
          const frame = JSON.parse(line) as RunFrame;
          frames.push(frame);
          w.events.push('child.send');
          if (mode === 'refused' || mode === 'failed') {
            opts.onStdoutChunk?.(
              `${JSON.stringify({
                kind: CHILD_RESULT_KIND,
                status: mode,
                code: 'invocation_failed',
                created: [],
                cleaned: [],
              })}\n`,
            );
            finish();
          }
          if (mode === 'ok') {
            void executedFrame(path.dirname(env.HOME!), frame.names).then((result) => {
              w.events.push('child.result');
              opts.onStdoutChunk?.(`${JSON.stringify(result)}\n`);
              finish();
            }, reject);
          }
          return true;
        },
        end: () => {
          w.events.push('child.stop');
          finish();
        },
      } as unknown as NodeJS.WritableStream);
      if (mode !== 'no-ready')
        queueMicrotask(() =>
          opts.onStdoutChunk?.(
            `${JSON.stringify({
              kind: CHILD_READY_KIND,
              installId: env.HAIVE_INSTALL_ID,
              pid: 123,
              node: { version: 'v26.0.0', platform: 'linux', arch: 'x64' },
              inventory: {
                ...childRuntime.inventory,
                recipeVersion: COHORT_RECIPE.version,
                recipeHash: COHORT_RECIPE_HASH,
              },
            })}\n`,
          ),
        );
    });
  };
  const input = { ...w.options, images, childRuntime };
  const deps = {
    startObservationStores: start,
    child: {
      collect,
      resolveEntry: () => ({ entry: '/abs/observation-child.ts', loader: 'tsx' as const }),
      killGraceMs: 5,
    },
  };
  return { ...w, input, deps, calls, frames, stores, start, close };
}

describe('production judge composition', () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }),
  );
  afterEach(() => {
    vi.useRealTimers();
    removeTempDirs();
  });

  it.each([false, true])(
    'judge evidence keeps only the approved price (served key differs = %s)',
    async (differs) => {
      const w = world();
      const servedModel = differs ? 'approved-other' : 'judge-served-a';
      const row: LivePriceRow = {
        id: 'approved-judge',
        provider: 'claude-code',
        modelKey: servedModel,
        source: 'manual',
        effectiveFrom: new Date(0),
        rates: {
          inputRate: 0.00001,
          outputRate: 0.00002,
          cacheReadRate: 0.00001,
          cacheWriteRate: 0.00001,
          cacheWrite1hRate: 0.00001,
        },
      };
      const rows = vi.fn(async () => [row]);
      const pricing = createRunPricing(
        {} as never,
        {
          admission: { aggregate: { usd: 10 }, judge: { usd: 10 }, allowUnbounded: [] },
          runtime: {
            judge: { profile: { adapter: 'claude-code', servedModel } },
            admission: { candidateEnvelope: { usd: 1, tokens: 100 } },
          },
        } as never,
        {
          loadLivePrices: rows,
          loadFeedGate: async () => ({ autoUpdateEnabled: false, preferredFeed: null }),
        },
      );
      expect((await pricing.check('candidate')).ok).toBe(true);
      rows.mockResolvedValue([]);
      const lookup = vi.fn(async (provider: string, model: string) =>
        pricing.chosen(provider, model, 'candidate'),
      );
      const port = createProductionJudgePort({ ...w.input, priceLookup: lookup }, w.deps);
      const evidence = await drive(port.execute(w.req, {}));
      expect(lookup).toHaveBeenCalledWith('claude-code', 'judge-served-a', w.req);
      expect(evidence.provider.chosen).toEqual(differs ? null : row);
      expect(rows).toHaveBeenCalledTimes(1);
      expect(w.fake.isEmpty()).toBe(true);
    },
  );

  it('records the application price lookup in judge evidence, preserving unknown on failure', async () => {
    const row: LivePriceRow = {
      id: 'synthetic-price',
      provider: 'claude-code',
      modelKey: 'judge-served-a',
      source: 'manual',
      effectiveFrom: new Date(0),
      rates: {
        inputRate: 0.00001,
        outputRate: 0.00002,
        cacheReadRate: 0.00001,
        cacheWriteRate: 0.00001,
        cacheWrite1hRate: 0.00001,
      },
    };
    for (const fail of [false, true]) {
      const w = world();
      const priceLookup = vi.fn(async () => {
        if (fail) throw new Error('private database detail');
        return row;
      });
      const port = createProductionJudgePort({ ...w.input, priceLookup }, w.deps);
      const proof = await drive(port.prove!(w.req, {}));
      if (!proof.ok) throw new Error(proof.code);
      expect(priceLookup).not.toHaveBeenCalled();
      const evidence = await drive(port.execute(w.req, { proof: proof.proof }));
      await drive(proof.proof.release());
      expect(priceLookup).toHaveBeenCalledTimes(1);
      expect(evidence.provider!.chosen).toBe(fail ? null : row);
      expect(w.close).toHaveBeenCalledTimes(1);
    }
  });

  it('provisions before the stamp and reaches the existing launcher once, with the guarded frame', async () => {
    const w = world();
    const port = createProductionJudgePort(w.input, w.deps);
    const proof = await drive(port.prove!(w.req, {}));
    expect(proof.ok).toBe(true);
    if (!proof.ok) throw new Error(proof.code);
    expect(w.start).toHaveBeenCalledTimes(1);
    expect(w.calls).toEqual([]);
    w.events.push('stamp');
    const evidence = await drive(port.execute(w.req, { proof: proof.proof }));
    await drive(proof.proof.release());
    expect(w.calls).toHaveLength(1);
    expect(w.frames).toHaveLength(1);
    expect(w.events.indexOf('stores.start')).toBeLessThan(w.events.indexOf('acquire'));
    expect(w.events.indexOf('stamp')).toBeLessThan(w.events.indexOf('child.send'));
    expect(w.events.indexOf('child.stop')).toBeLessThan(w.events.indexOf('stores.close'));
    expect(w.close).toHaveBeenCalledTimes(1);
    const frame = w.frames[0]!;
    expect(frame.repo).toBeUndefined();
    expect(frame.names.helpers).toEqual([]);
    expect(frame.image).toBe(w.profile.imageIdentity);
    expect(frame.spec).toEqual(w.spec);
    expect(frame.resources.owned.bindRoots).toEqual([frame.resources.wrappers.workerPath]);
    expect(Object.keys(frame.resources.networks)).toEqual(['sandbox']);
    expect(JSON.stringify(frame)).not.toContain('private_pass');
    expect(JSON.stringify(frame.spec)).not.toContain(w.secret);
    expect(JSON.stringify(frame.leaseEnv)).toContain(w.secret);
    expect(JSON.stringify(w.calls)).not.toContain(w.secret);
    const env = w.calls[0]![2].supervision!.commandEnv!;
    const start = w.start.mock.calls[0]![0];
    expect(start.images).toEqual(images);
    expect(env.HAIVE_INSTALL_ID).toBe(start.identity.installId);
    expect(env.HOME).toMatch(/\/home$/);
    expect(env.DATABASE_URL).toBe(w.stores.child.databaseUrl);
    expect(env.REDIS_URL).toBe(w.stores.child.redisUrl);
    expect(evidence.isolation?.mcp.configured).toEqual([]);
    expect(evidence.isolation?.image.configSha256).toBe(w.profile.configSha256);
    expect(JSON.stringify(evidence)).not.toContain(w.secret);
    expect(readdirSync(w.scopes)).toEqual([]);
    await expect(port.execute(w.req, { proof: proof.proof })).rejects.toMatchObject({
      code: 'proof_released',
    });
    expect(w.calls).toHaveLength(1);
  });

  it('classifies an unverified journalled store removal as a cleanup leak, not another judge call', async () => {
    const w = world();
    let storeId = '';
    w.start.mockImplementationOnce(async ({ docker, journal, identity }) => {
      const name = ownedContainerName(identity);
      await journal.intend('container', name, 'postgres');
      const result = await docker([
        'run',
        '-d',
        '--pull',
        'never',
        '--name',
        name,
        ...Object.entries(ownershipLabels(identity, 'postgres')).flatMap(([k, v]) => [
          '--label',
          `${k}=${v}`,
        ]),
        images.postgres,
      ]);
      expect(result.exitCode).toBe(0);
      storeId = result.stdout.trim();
      await journal.created(name, storeId);
      w.fake.hooks.push({
        match: (args) => args[0] === 'rm' && args.includes(storeId),
        action: 'fail',
      });
      return w.stores;
    });
    const evidence = await drive(createProductionJudgePort(w.input, w.deps).execute(w.req, {}));
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(w.fake.containers.some((c) => c.id === storeId)).toBe(true);
    expect(evidence.isolation?.created.containers).toContain(storeId);
    expect(evidence.isolation?.removed.containers).not.toContain(storeId);
    expect(
      verifyJudgeIsolation(evidence.isolation, {
        profile: w.profile,
        usedScratch: new Set(),
        sharedReadOnlyVolumes: [],
        promptSha256: w.promptSha256,
      }),
    ).toEqual([]);
    expect(verifyJudgeCleanup(evidence.outcome, evidence.isolation)).toEqual([
      'cleanup_unverified',
    ]);
  });

  it('names missing stores before any effect, instead of hiding it behind child wiring', async () => {
    const w = world();
    const options = buildProductionJudgeOptions(w.input, w.deps);
    const port = createJudgePort({ ...options, startStores: undefined });
    await expect(port.execute(w.req, {})).rejects.toMatchObject({ code: 'stores_unwired' });
    expect(w.events).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(await port.prove!(w.req, {})).toEqual({ ok: false, code: 'prepare_failed' });
  });

  it('a failed store start refuses before lease acquisition or dispatch', async () => {
    const w = world();
    w.start.mockRejectedValueOnce(new Error(`untrusted ${w.secret}`));
    const port = createProductionJudgePort(w.input, w.deps);
    expect(await drive(port.prove!(w.req, {}))).toEqual({ ok: false, code: 'store_unreachable' });
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('refuses a store handle without child wiring before acquiring or dispatching', async () => {
    const w = world();
    w.start.mockResolvedValueOnce({
      ...w.stores,
      child: undefined,
    } as unknown as ObservationStores);
    const port = createProductionJudgePort(w.input, w.deps);
    expect(await drive(port.prove!(w.req, {}))).toEqual({ ok: false, code: 'store_unreachable' });
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it.each(['abort', 'timeout', 'ready-timeout'] as const)(
    'cleans the child and stores on %s',
    async (kind) => {
      const w = world(kind === 'ready-timeout' ? 'no-ready' : 'hang');
      const controller = new AbortController();
      const port = createProductionJudgePort(w.input, w.deps);
      const result = settled(port.execute(w.req, { signal: controller.signal }));
      await reached(() =>
        kind === 'ready-timeout' ? w.calls.length === 1 : w.frames.length === 1,
      );
      if (kind === 'abort') controller.abort();
      else
        await vi.advanceTimersByTimeAsync(
          kind === 'ready-timeout'
            ? w.timeouts.childReadyMs + 5
            : w.req.limits.timeoutMs + w.timeouts.releaseMs + 5,
        );
      expect(await drive(result)).toMatchObject({
        e: {
          code:
            kind === 'abort'
              ? 'child_aborted'
              : kind === 'ready-timeout'
                ? 'child_ready_timeout'
                : 'child_error',
        },
      });
      expect(w.close).toHaveBeenCalledTimes(1);
      expect(w.events.indexOf('child.stop')).toBeLessThan(w.events.indexOf('stores.close'));
      expect(w.calls).toHaveLength(1);
      expect(w.frames).toHaveLength(kind === 'ready-timeout' ? 0 : 1);
      expect(readdirSync(w.scopes)).toEqual([]);
    },
  );

  it('closes unused proofs and a store start that settles after abort', async () => {
    const w = world();
    const port = createProductionJudgePort(w.input, w.deps);
    const proof = await drive(port.prove!(w.req, {}));
    if (!proof.ok) throw new Error(proof.code);
    await drive(proof.proof.release());
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(w.calls).toEqual([]);

    const later = world();
    const starting = late<ObservationStores>();
    later.start.mockReturnValueOnce(starting.promise);
    const controller = new AbortController();
    const pending = createProductionJudgePort(later.input, later.deps).prove!(later.req, {
      signal: controller.signal,
    });
    await reached(() => later.start.mock.calls.length === 1);
    controller.abort();
    starting.settle(later.stores);
    expect(await drive(pending)).toEqual({ ok: false, code: 'store_unreachable' });
    expect(later.close).toHaveBeenCalledTimes(1);
    expect(later.calls).toEqual([]);
  });

  it('closes stores exactly once after a lease failure following store start', async () => {
    const w = world('ok', {
      acquireImpl: async () => {
        throw new Error('lease_refused');
      },
    });
    const port = createProductionJudgePort(w.input, w.deps);
    expect(await drive(port.prove!(w.req, {}))).toEqual({ ok: false, code: 'lease_unavailable' });
    expect(w.start).toHaveBeenCalledTimes(1);
    expect(w.events.indexOf('stores.start')).toBeLessThan(w.events.indexOf('acquire'));
    expect(w.calls).toEqual([]);
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it.each(['refused', 'failed'] as const)(
    'closes stores exactly once after a non-executed child result: %s',
    async (status) => {
      const w = world(status);
      const port = createProductionJudgePort(w.input, w.deps);
      await expect(drive(port.execute(w.req, {}))).rejects.toMatchObject({
        code: status === 'refused' ? 'child_refused' : `child_${status}:invocation_failed`,
      });
      expect(w.calls).toHaveLength(1);
      expect(w.close).toHaveBeenCalledTimes(1);
      expect(w.events.indexOf('child.stop')).toBeLessThan(w.events.indexOf('stores.close'));
      expect(readdirSync(w.scopes)).toEqual([]);
    },
  );

  it('closes stores exactly once after unused proof hold expiry', async () => {
    const w = world();
    const port = createProductionJudgePort(w.input, w.deps);
    const proof = await drive(port.prove!(w.req, {}));
    if (!proof.ok) throw new Error(proof.code);
    await vi.advanceTimersByTimeAsync(w.timeouts.holdMs);
    await expect(drive(port.execute(w.req, { proof: proof.proof }))).rejects.toMatchObject({
      code: 'proof_released',
    });
    await drive(proof.proof.release());
    expect(w.calls).toEqual([]);
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('closes stores exactly once after a late abort following the proof', async () => {
    const w = world();
    const controller = new AbortController();
    const port = createProductionJudgePort(w.input, w.deps);
    const proof = await drive(port.prove!(w.req, { signal: controller.signal }));
    if (!proof.ok) throw new Error(proof.code);
    controller.abort();
    await expect(drive(port.execute(w.req, { proof: proof.proof }))).rejects.toMatchObject({
      code: 'proof_released',
    });
    await drive(proof.proof.release());
    expect(w.calls).toEqual([]);
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it('bounds a store start that hangs before the proof and closes its late handle', async () => {
    const w = world();
    const starting = late<ObservationStores>();
    w.start.mockReturnValueOnce(starting.promise);
    const port = createProductionJudgePort(w.input, w.deps);
    const proof = port.prove!(w.req, {});
    await reached(() => w.start.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(w.timeouts.proveMs + w.timeouts.releaseMs);
    expect(await drive(proof)).toEqual({ ok: false, code: 'store_unreachable' });
    expect(w.start.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(w.broker.acquireCalls).toEqual([]);
    expect(w.calls).toEqual([]);
    starting.settle(w.stores);
    await reached(() => w.close.mock.calls.length === 1);
  });

  it('bounds store close after the child has stopped', async () => {
    const w = world();
    w.close.mockImplementationOnce(() => new Promise(() => undefined));
    const result = createProductionJudgePort(w.input, w.deps).execute(w.req, {});
    await reached(() => w.close.mock.calls.length === 1);
    expect(w.events).toContain('child.stop');
    await vi.advanceTimersByTimeAsync(w.timeouts.releaseMs);
    await drive(result);
    expect(w.close).toHaveBeenCalledTimes(1);
    expect(readdirSync(w.scopes)).toEqual([]);
  });

  it.each(['postgres', 'redis'] as const)(
    'refuses an unpinned %s image before composing',
    (key) => {
      const w = world();
      expect(() =>
        createProductionJudgePort({ ...w.input, images: { ...images, [key]: w.secret } }, w.deps),
      ).toThrow('image_id_invalid');
      expect(w.start).not.toHaveBeenCalled();
      expect(w.calls).toEqual([]);
    },
  );
});
