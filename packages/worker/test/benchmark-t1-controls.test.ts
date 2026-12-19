// T1 handoff controls 5 and 6 and the effort-source pin (S3 PR A). Every control is green at base
// because the code already behaves this way; each carries a negative control (the same input
// without the tamper resolves) so it can be seen to fail for the stated cause only.
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type { DispatchPlan } from '../src/orchestrator/dispatcher.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { lstatNoFollow } from '@haive/shared/fs-safe';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { promptBytes, readPreparation, type FixtureRef } from '../src/benchmark/capture.js';
import {
  captureBenchmarkUnit,
  deliveryHash,
  prepareBenchmarkUnit,
  type BenchmarkProvider,
} from '../src/benchmark/prepare-unit.js';
import { getObject, putObject } from '../src/benchmark/manifest-inputs.js';
import { decodePreparation } from '../src/benchmark/preparation-payload.js';
import {
  environment,
  example,
  prepareCtx,
  provider,
  sourceHashes,
  tree,
} from './support/benchmark-capture-example.js';

const services = vi.hoisted(() => ({
  database: vi.fn(() => {
    throw new Error('Forbidden live database');
  }),
  redis: vi.fn(() => {
    throw new Error('Forbidden Redis');
  }),
  executor: vi.fn(() => {
    throw new Error('Forbidden model executor');
  }),
}));
vi.mock('postgres', () => ({ default: services.database }));
vi.mock('ioredis', () => ({ default: services.redis, Redis: services.redis }));
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  executeByKind: services.executor,
  executeCliSpec: services.executor,
}));

const files = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<object>()),
  openFileNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const value = files.value[rel];
    if (value === undefined) return null;
    const data = Buffer.from(value);
    return {
      stat: async () => ({ nlink: 1, size: data.length, mode: 0o644, mtimeMs: 0, ctimeMs: 0 }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: data.copy(buffer, offset, position, position + length),
      }),
      close: async () => {},
    };
  }),
  readdirNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const prefix = rel ? `${rel}/` : '';
    const names = new Map<string, boolean>();
    for (const path of Object.keys(files.value)) {
      if (!path.startsWith(prefix)) continue;
      const tail = path.slice(prefix.length);
      const name = tail.split('/')[0]!;
      names.set(name, tail.includes('/'));
    }
    return [...names].map(([name, directory]) => ({
      name,
      isDirectory: () => directory,
      isFile: () => !directory,
    }));
  }),
  readFileNoFollow: vi.fn(async (_anchor: string, rel: string) => {
    const value = files.value[rel];
    if (value === undefined) return null;
    const data = Buffer.from(value);
    return { data, size: data.length, truncated: false };
  }),
  readTextNoFollow: vi.fn(async (_anchor: string, rel: string) => files.value[rel] ?? null),
  lstatNoFollow: vi.fn(async (_anchor: string, rel: string) =>
    Object.hasOwn(files.value, rel) ? { kind: 'file' } : null,
  ),
}));
afterEach(() => {
  files.value = {};
  vi.restoreAllMocks();
  vi.mocked(lstatNoFollow).mockClear();
});

function cliSpec(plan: DispatchPlan): CliCommandSpec {
  if (plan.invocation?.kind !== 'cli') throw new Error('Expected exactly one CLI command');
  return plan.invocation.spec;
}

type Example = Awaited<ReturnType<typeof example>>;
function seeds(args: Example['args']) {
  return {
    packId: args.packId,
    provenance: args.provenance,
    readSet: args.readSet,
    sourceHashes,
    retrievalSnapshot: args.retrievalSnapshot,
    treeBefore: tree,
    environment,
    identity: {
      unitId: args.unitId,
      stepId: args.stepId,
      shape: args.shape,
      agentId: args.agentId,
      seat: args.seat,
    },
  };
}
/** A v2 first capture under the given cell provider (default: the codex baseline). */
async function first(
  stepId = '00-triage',
  enabled = false,
  mutate: (reads: Example['reads']) => void = () => {},
  baseline: BenchmarkProvider = provider,
) {
  const { args, reads } = await example(stepId, enabled);
  mutate(reads);
  return captureBenchmarkUnit(seeds(args), { ...prepareCtx(), provider: baseline });
}
function v2(ref: FixtureRef) {
  const preparation = readPreparation(ref);
  if (preparation.schemaVersion !== 2) throw new Error('Expected v2');
  return preparation;
}
/** Flip one byte of a stored object in place; the ref keeps the old digest and length. */
function flipObjectByte(ref: FixtureRef, object: { sha256: string }) {
  const data = Buffer.from(ref.objects.get(object.sha256)!);
  data[0] = data[0]! ^ 0xff;
  ref.objects.set(object.sha256, data);
}

const ampProvider: BenchmarkProvider = {
  ...provider,
  id: randomUUID(),
  name: 'amp',
  effortLevel: null,
};

describe('T1 control 5: baseline and comparison cells', () => {
  it('[control 5a] a different cell provider replays its own regenerated bytes, never the baseline bytes', async () => {
    const { ref, prepared } = await first();
    const baselineFinal = promptBytes(ref, ref.fixture.finalPrompt);
    const baselineDelivery = v2(ref).deliveryHash;
    // Negative control: the baseline provider reproduces the frozen bytes exactly.
    const same = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(same.dispatchPlan.effectivePrompt).toBe(baselineFinal);
    expect(deliveryHash(same.dispatchPlan)).toBe(baselineDelivery);

    const cellProvider = { ...ampProvider };
    const cell = await prepareBenchmarkUnit(ref, { ...prepareCtx(), provider: cellProvider });
    // Portable input is shared; final bytes and delivery are the cell's own.
    expect(cell.sourcePrompt).toBe(prepared.sourcePrompt);
    expect(cell.sourcePrompt).toBe(promptBytes(ref, ref.fixture.sourcePrompt));
    expect(cell.dispatchPlan.effectivePrompt).not.toBe(baselineFinal);
    expect(deliveryHash(cell.dispatchPlan)).not.toBe(baselineDelivery);
    expect(cliSpec(cell.dispatchPlan).command).not.toBe(cliSpec(same.dispatchPlan).command);
    // Regenerated from the same portable inputs: equals a fresh first capture taken with the cell.
    const fresh = await first('00-triage', false, () => {}, cellProvider);
    expect(cell.dispatchPlan.effectivePrompt).toBe(
      promptBytes(fresh.ref, fresh.ref.fixture.finalPrompt),
    );
    expect(deliveryHash(cell.dispatchPlan)).toBe(v2(fresh.ref).deliveryHash);
    // Negative control: a corrupted frozen final prompt still refuses under the baseline provider
    // while the non-baseline cell (no baseline comparison) still resolves.
    const bytes = Buffer.from('Changed final');
    ref.objects.set(sha256(bytes), bytes);
    ref.fixture.finalPrompt = { sha256: sha256(bytes), bytes: bytes.length };
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
      'Frozen baseline final prompt drift',
    );
    await expect(
      prepareBenchmarkUnit(ref, { ...prepareCtx(), provider: cellProvider }),
    ).resolves.toMatchObject({ sourcePrompt: prepared.sourcePrompt });
  });

  it('[control 5b] a corrupted baseline prompt, delivery or prompt object refuses with its own message', async () => {
    const { ref } = await first();
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();

    const finalPrompt = ref.fixture.finalPrompt;
    const changed = Buffer.from('Changed final');
    ref.objects.set(sha256(changed), changed);
    ref.fixture.finalPrompt = { sha256: sha256(changed), bytes: changed.length };
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
      'Frozen baseline final prompt drift',
    );
    ref.fixture.finalPrompt = finalPrompt;
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();

    const preparationRef = ref.fixture.preparation;
    const preparation = v2(ref);
    preparation.deliveryHash = sha256('Changed argv');
    ref.fixture.preparation = putObject(ref.objects, preparation);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
      'Frozen baseline delivery drift',
    );
    ref.fixture.preparation = preparationRef;
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();

    // The prompt OBJECT itself: same digest and length, flipped byte.
    const original = Buffer.from(ref.objects.get(finalPrompt.sha256)!);
    flipObjectByte(ref, finalPrompt);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
      'Missing/corrupt prompt object',
    );
    ref.objects.set(finalPrompt.sha256, original);
    await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();
  });

  it.each(['missing', 'duplicate', 'mode', 'verdict'])(
    '[control 5c] a %s frozen instruction scan on a v2 preparation refuses specifically',
    async (change) => {
      const { ref } = await first('08c-code-review', false, (reads) => {
        reads.rules.isolation = true;
      });
      // Negative control: the untampered v2 capture replays.
      await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();
      const preparation = v2(ref);
      const scan = preparation.instructionScans.find((s) => s.provider === provider.name)!;
      expect(scan).toBeDefined();
      if (change === 'missing')
        preparation.instructionScans = preparation.instructionScans.filter((s) => s !== scan);
      else if (change === 'duplicate') preparation.instructionScans.push(scan);
      else if (change === 'mode') scan.rulesFileMode = 'import';
      else scan.namesAgentPath = !scan.namesAgentPath;
      ref.fixture.preparation = putObject(ref.objects, preparation);
      await expect(prepareBenchmarkUnit(ref, prepareCtx())).rejects.toThrow(
        change === 'verdict'
          ? 'Frozen instruction scan drift'
          : 'Missing/mixed frozen instruction scan',
      );
    },
  );

  it('[control 5d] the effort source is recomputed on replay and pinned per scenario', async () => {
    // The source is NOT stored in the preparation (only the requested level is); replay recomputes
    // prepared.dispatchPlan.effort from the adapter scale, the provider and ctx.effortLevel.
    const { ref } = await first();
    expect(Object.keys(v2(ref).baselineDispatch).sort()).toEqual([
      'codexAppServer',
      'effortLevel',
      'provider',
      'steeringRequested',
    ]);
    const effort = async (ctx: object) =>
      (await prepareBenchmarkUnit(ref, { ...prepareCtx(), ...ctx })).dispatchPlan.effort;
    // The codex test provider stores 'high', so the level is the provider's, not the scale max.
    expect(await effort({})).toEqual({ level: 'high', source: 'provider' });
    expect(await effort({ effortLevel: 'xhigh' })).toEqual({ level: 'xhigh', source: 'step' });
    expect(await effort({ provider: { ...provider, effortLevel: null } })).toEqual({
      level: 'ultra',
      source: 'scale_max',
    });
    await expect(effort({ effortLevel: 'invalid' })).rejects.toThrow(
      'Unsupported benchmark effort',
    );
    expect(await effort({ provider: ampProvider })).toEqual({ level: null, source: 'none' });
  });
});

describe('T1 control 6: authored .ddev and smuggling refusals', () => {
  const DISAGREE = 'Frozen implementation check setting/rows disagree';
  it('[control 6a] an authored .ddev/config.yaml with checks on refuses before the frozen-read checks', async () => {
    const pkg = { 'package.json': '{"scripts":{"test":"vitest","typecheck":"tsc"}}' };
    files.value = { ...pkg };
    const { ref } = await example('07-phase-2-implement', true);
    // (i) negative control: without the .ddev file the identical ref resolves with the checks on.
    const clean = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(clean.sourcePrompt).toContain('exact verification commands');
    vi.mocked(lstatNoFollow).mockClear();

    files.value = { ...pkg, '.ddev/config.yaml': 'name: x' };
    const refusal = await prepareBenchmarkUnit(ref, prepareCtx()).then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(refusal?.message).toBe(DISAGREE);
    // (iv) the two refusals that share the cause space are not what fired.
    expect(refusal?.message).not.toBe('Unused frozen database reads');
    expect(refusal?.message).not.toBe('Missing frozen read or refused write during preparation');
    // (ii) the probe was the relative workspace path.
    expect(vi.mocked(lstatNoFollow).mock.calls.map((c) => c[1])).toContain('.ddev/config.yaml');

    // (iii) checks OFF with the .ddev file present: never read, resolves.
    files.value = { ...pkg };
    const off = await example('07-phase-2-implement', false);
    files.value = { ...pkg, '.ddev/config.yaml': 'name: x' };
    vi.mocked(lstatNoFollow).mockClear();
    await expect(prepareBenchmarkUnit(off.ref, prepareCtx())).resolves.toBeDefined();
    expect(vi.mocked(lstatNoFollow).mock.calls.map((c) => c[1])).not.toContain('.ddev/config.yaml');
  });

  describe('[control 6b] smuggling', () => {
    it('refuses a canary key in the read set with the strict-object issue', async () => {
      const { args } = await example();
      await expect(captureBenchmarkUnit(seeds(args), prepareCtx())).resolves.toBeDefined();
      await expect(
        captureBenchmarkUnit(
          { ...seeds(args), readSet: { ...args.readSet, gradingKey: 'canary' } } as never,
          prepareCtx(),
        ),
      ).rejects.toMatchObject({
        name: 'ZodError',
        issues: [{ code: 'unrecognized_keys', keys: ['gradingKey'] }],
      });
    });

    it('refuses a prompt override on first capture', async () => {
      const { args } = await example();
      await expect(captureBenchmarkUnit(seeds(args), prepareCtx())).resolves.toBeDefined();
      for (const key of ['sourcePrompt', 'adaptedPrompt'])
        await expect(
          captureBenchmarkUnit({ ...seeds(args), [key]: 'FORGED' } as never, prepareCtx()),
        ).rejects.toThrow('Unsupported first-capture input');
    });

    it.each(['envVars', 'cliArgs', 'executablePath'])(
      'refuses a provider extra key %s',
      async (key) => {
        const { ref } = await first();
        await expect(prepareBenchmarkUnit(ref, prepareCtx())).resolves.toBeDefined();
        await expect(
          prepareBenchmarkUnit(ref, {
            ...prepareCtx(),
            provider: { ...provider, [key]: {} },
          } as never),
        ).rejects.toMatchObject({
          name: 'ZodError',
          issues: [{ code: 'unrecognized_keys', keys: [key] }],
        });
      },
    );

    it('refuses an extra top-level key in a v2 preparation', async () => {
      const { ref } = await first();
      const payload = getObject(ref.objects, ref.fixture.preparation) as Record<string, unknown>;
      expect(() => decodePreparation(payload)).not.toThrow();
      expect(() => decodePreparation({ ...payload, extra: true })).toThrow(
        expect.objectContaining({
          name: 'ZodError',
          issues: [expect.objectContaining({ code: 'unrecognized_keys', keys: ['extra'] })],
        }),
      );
    });

    it('refuses an app-server verdict that names another provider', async () => {
      const verdict = {
        status: 'supported' as const,
        providerCliVersion: provider.cliVersion,
        binaryVersion: provider.cliVersion,
        stage: null,
        detail: null,
        source: 'probe' as const,
        at: '2026-12-16T00:00:00.000Z',
      };
      const { args } = await example();
      const own = {
        ...prepareCtx(),
        steeringRequested: true,
        codexAppServer: { [provider.id]: verdict },
      };
      await expect(captureBenchmarkUnit(seeds(args), own)).resolves.toBeDefined();
      await expect(
        captureBenchmarkUnit(seeds(args), {
          ...own,
          codexAppServer: { [provider.id]: verdict, [randomUUID()]: verdict },
        }),
      ).rejects.toMatchObject({
        issues: [{ message: 'App-server verdict must select only the baseline provider' }],
      });
      await expect(
        captureBenchmarkUnit(seeds(args), { ...own, codexAppServer: { [randomUUID()]: verdict } }),
      ).rejects.toMatchObject({
        issues: [{ message: 'App-server verdict must select only the baseline provider' }],
      });
    });

    it('refuses a host path outside the approved typed pointers', async () => {
      const { ref } = await first();
      const payload = v2(ref);
      expect(() => decodePreparation(payload)).not.toThrow();
      // A host path under an approved key but not the sentinel is nonportable.
      const bad = structuredClone(payload);
      bad.readSet.detect.worktreePath = '/home/someone/repo';
      expect(() => decodePreparation(bad)).toThrow('Nonportable host path binding');
      // The sentinel under an unapproved key is not a binding surface.
      const stray = structuredClone(payload);
      stray.readSet.detect.somewhere = '/__haive_benchmark_workspace__';
      expect(() => decodePreparation(stray)).toThrow('Unapproved workspace field');
    });
  });

  it('[control 6c] putObject stores a genuinely empty object as the two bytes {}', () => {
    const objects = new Map<string, Buffer>();
    const object = putObject(objects, {});
    expect(object.bytes).toBe(2);
    expect(objects.get(object.sha256)!.toString()).toBe('{}');
    expect(getObject(objects, object)).toEqual({});
  });
});
