// S3 PR A harness: transport-policy single source (control 7). Written BEFORE the builder.
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type { DispatchPlan } from '../src/orchestrator/dispatcher.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@haive/module-benchmarks/pack-codec';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import {
  TransportPolicyRefusal,
  type TransportPolicy,
} from '../src/cli-adapters/transport-policy.js';
import {
  prepareBenchmarkUnit,
  captureBenchmarkUnit,
  deliveryHash,
  type BenchmarkProvider,
} from '../src/benchmark/prepare-unit.js';
import { promptBytes, readPreparation } from '../src/benchmark/capture.js';
import {
  frozenReadSetSchema,
  putObject,
  type FrozenReadSet,
} from '../src/benchmark/manifest-inputs.js';
import {
  example,
  prepareCtx,
  provider,
  environment,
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
});

function cliSpec(plan: DispatchPlan): CliCommandSpec {
  if (plan.invocation?.kind !== 'cli') throw new Error('Expected exactly one CLI command');
  return plan.invocation.spec;
}
const claude: BenchmarkProvider = { ...provider, name: 'claude-code', cliVersion: 'claude-pinned' };
const claudeCtx = () => ({ ...prepareCtx(), provider: claude });
// A legacy preparation pins the environment's cli version, so only the adapter name changes.
const legacyClaudeCtx = () => ({
  ...prepareCtx(),
  provider: { ...provider, name: 'claude-code' as const },
});
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const policy = (over: Partial<TransportPolicy> = {}): TransportPolicy => ({
  model: null,
  effort: null,
  nativeWebDenied: false,
  toolsOff: false,
  mcp: 'inherit',
  ...over,
});
type Ragged = { mcpSurface: { rag: { enabled: boolean } } };
const ragEnabled = (r: { phaseArgs: { request: unknown } }) =>
  (r.phaseArgs.request as Ragged).mcpSurface.rag.enabled;
// The base runtime schema is strict, so the field is sent only once the contract adds it.
const withRagInternal = (readSet: FrozenReadSet): FrozenReadSet =>
  'ragMode' in frozenReadSetSchema.shape.runtime.shape
    ? ({ ...readSet, runtime: { ...readSet.runtime, ragMode: 'internal' } } as FrozenReadSet)
    : readSet;

/** A v2 first capture, policy-free, on the claude-code adapter (its baseline compares). */
async function firstClaude(stepId = '00-triage') {
  const { args } = await example(stepId);
  return captureBenchmarkUnit(
    {
      packId: args.packId,
      provenance: args.provenance,
      readSet: withRagInternal(args.readSet),
      sourceHashes,
      retrievalSnapshot: args.retrievalSnapshot,
      treeBefore: tree,
      environment: { ...environment, cliVersion: claude.cliVersion },
      identity: {
        unitId: args.unitId,
        stepId: args.stepId,
        shape: args.shape,
        agentId: args.agentId,
        seat: args.seat,
      },
    },
    claudeCtx(),
  );
}
async function refusal(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  return '<<not refused>>';
}
afterEach(() => vi.restoreAllMocks());

describe('[control 7] one source for effort', () => {
  it('[control 7] a policy effort alone is delivered once, recorded as a step choice', async () => {
    const { ref } = await firstClaude();
    const low = await prepareBenchmarkUnit(ref, {
      ...claudeCtx(),
      transportPolicy: policy({ effort: 'low' }),
    });
    expect(low.dispatchPlan.effort).toEqual({ level: 'low', source: 'step' });
    const spec = cliSpec(low.dispatchPlan);
    expect(spec.env?.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
    expect(spec.args.filter((arg) => /effort/i.test(arg))).toEqual([]);
    expect(spec.transportPolicy?.policy.effort).toBe('low');
    // Negative control: another policy effort is the delivered one.
    const medium = await prepareBenchmarkUnit(ref, {
      ...claudeCtx(),
      transportPolicy: policy({ effort: 'medium' }),
    });
    expect(cliSpec(medium.dispatchPlan).env?.CLAUDE_CODE_EFFORT_LEVEL).toBe('medium');
    expect(medium.dispatchPlan.effort).toEqual({ level: 'medium', source: 'step' });
  });
  it('[control 7] an equal per-invocation effort is also accepted and still stamped', async () => {
    const { ref } = await firstClaude();
    const result = await prepareBenchmarkUnit(ref, {
      ...claudeCtx(),
      effortLevel: 'low',
      transportPolicy: policy({ effort: 'low' }),
    });
    expect(result.dispatchPlan.effort).toEqual({ level: 'low', source: 'step' });
    expect(cliSpec(result.dispatchPlan).transportPolicy?.policy.effort).toBe('low');
  });
  it('[control 7] a differing effortLevel reaches the real resolvePolicy refusal', async () => {
    const { ref } = await firstClaude();
    const resolve = vi.spyOn(cliAdapterRegistry.get('claude-code') as never, 'resolvePolicy');
    const error = await refusal(
      prepareBenchmarkUnit(ref, {
        ...claudeCtx(),
        effortLevel: 'high',
        transportPolicy: policy({ effort: 'low' }),
      }),
    );
    expect(error).toBeInstanceOf(TransportPolicyRefusal);
    expect(error).toMatchObject({
      name: 'TransportPolicyRefusal',
      code: 'invalid-policy',
      capability: 'effort',
    });
    expect(resolve).toHaveBeenCalled();
  });
  it('[control 7] with no policy a per-invocation effort is still delivered (green at base)', async () => {
    const { ref } = await firstClaude();
    const result = await prepareBenchmarkUnit(ref, { ...claudeCtx(), effortLevel: 'low' });
    expect(result.dispatchPlan.effort).toEqual({ level: 'low', source: 'step' });
    expect(cliSpec(result.dispatchPlan).transportPolicy).toBeUndefined();
  });
});

describe('[control 7] a policy makes the replay non-baseline', () => {
  const policies: [string, TransportPolicy][] = [
    ['toolsOff (changes prompt and delivery)', policy({ toolsOff: true })],
    ['nativeWebDenied (changes delivery only)', policy({ nativeWebDenied: true })],
  ];
  it.each(policies)('[control 7] %s: no baseline drift check, policy is applied', async (_n, p) => {
    const { ref, prepared } = await firstClaude();
    const free = await prepareBenchmarkUnit(ref, claudeCtx());
    const governed = await prepareBenchmarkUnit(ref, { ...claudeCtx(), transportPolicy: p });
    expect(cliSpec(governed.dispatchPlan).transportPolicy?.policy).toMatchObject(p);
    expect(deliveryHash(governed.dispatchPlan)).not.toBe(deliveryHash(free.dispatchPlan));
    expect(deliveryHash(free.dispatchPlan)).toBe(deliveryHash(prepared.dispatchPlan));
    // Corrupt the frozen final prompt and delivery: only a policy-free replay may still compare.
    const bytes = Buffer.from('Changed final');
    ref.objects.set(sha256(bytes), bytes);
    ref.fixture.finalPrompt = { sha256: sha256(bytes), bytes: bytes.length };
    expect(message(await refusal(prepareBenchmarkUnit(ref, claudeCtx())))).toContain(
      'Frozen baseline final prompt drift',
    );
    const stillGoverned = await refusal(
      prepareBenchmarkUnit(ref, { ...claudeCtx(), transportPolicy: p }),
    );
    expect(message(stillGoverned)).not.toContain('Frozen baseline');
    expect(stillGoverned).not.toBeInstanceOf(Error);
    expect(promptBytes(ref, ref.fixture.finalPrompt)).toBe('Changed final');
  });
  it('[control 7] policy-free replay still compares final prompt and delivery (green at base)', async () => {
    const { ref } = await firstClaude();
    await expect(prepareBenchmarkUnit(ref, claudeCtx())).resolves.toBeDefined();
    const preparation = readPreparation(ref);
    if (preparation.schemaVersion !== 2) throw new Error('Expected v2');
    preparation.deliveryHash = sha256('Changed argv');
    ref.fixture.preparation = putObject(ref.objects, preparation);
    const error = await refusal(prepareBenchmarkUnit(ref, claudeCtx()));
    expect(message(error)).toContain('Frozen baseline delivery drift');
  });
  it('[control 7] captureBenchmarkUnit refuses a policy: the first capture is policy-free', async () => {
    const { args } = await example();
    const attempt = (p?: TransportPolicy) =>
      captureBenchmarkUnit(
        {
          packId: args.packId,
          provenance: args.provenance,
          readSet: withRagInternal(args.readSet),
          sourceHashes,
          retrievalSnapshot: args.retrievalSnapshot,
          treeBefore: tree,
          environment: { ...environment, cliVersion: claude.cliVersion },
          identity: {
            unitId: args.unitId,
            stepId: args.stepId,
            shape: args.shape,
            agentId: args.agentId,
            seat: args.seat,
          },
        },
        { ...claudeCtx(), ...(p ? { transportPolicy: p } : {}) },
      );
    const error = await refusal(attempt(policy({ effort: 'low' })));
    expect(message(error)).toContain('First capture must be policy-free');
    // Negative control: the same capture without a policy succeeds.
    await expect(attempt()).resolves.toBeDefined();
  });
  it('[control 7] an adapter that ignores policies refuses one (unsupported-transport)', async () => {
    const { ref } = await example();
    const zai = { ...provider, name: 'zai' as const };
    const error = await refusal(
      prepareBenchmarkUnit(ref, {
        ...prepareCtx(),
        provider: zai,
        transportPolicy: policy({ toolsOff: true }),
      }),
    );
    expect(error).toBeInstanceOf(TransportPolicyRefusal);
    expect(error).toMatchObject({ code: 'unsupported-transport' });
    // Negative control: the same provider without a policy prepares.
    await expect(
      prepareBenchmarkUnit(ref, { ...prepareCtx(), provider: zai }),
    ).resolves.toBeDefined();
  });
});

describe('[control 7] the policy shapes the mcp surface and the fingerprint', () => {
  it.each([
    ['mcp none', false, policy({ mcp: 'none' })],
    ['toolsOff', false, policy({ toolsOff: true })],
    ['mcp inherit', true, policy({ mcp: 'inherit' })],
  ] as const)('[control 7] legacy preparation, policy %s: rag.enabled is %s', async (_n, on, p) => {
    const { ref } = await example();
    const result = await prepareBenchmarkUnit(ref, { ...legacyClaudeCtx(), transportPolicy: p });
    expect(ragEnabled(result)).toBe(on);
  });
  it.each([
    ['mcp none', false, policy({ mcp: 'none' })],
    ['toolsOff', false, policy({ toolsOff: true })],
    ['mcp inherit', true, policy({ mcp: 'inherit' })],
  ] as const)(
    '[control 7] v2 preparation with ragMode internal, policy %s: rag.enabled is %s',
    async (_n, on, p) => {
      const { ref } = await firstClaude();
      const result = await prepareBenchmarkUnit(ref, { ...claudeCtx(), transportPolicy: p });
      expect(ragEnabled(result)).toBe(on);
    },
  );
  it('[control 7] the fingerprint changes with the policy and between policies', async () => {
    const { ref } = await firstClaude();
    const run = async (p?: TransportPolicy) =>
      (await prepareBenchmarkUnit(ref, { ...claudeCtx(), ...(p ? { transportPolicy: p } : {}) }))
        .fingerprint;
    const free = await run();
    const tools = await run(policy({ toolsOff: true }));
    const web = await run(policy({ nativeWebDenied: true }));
    expect(tools).not.toBe(free);
    expect(web).not.toBe(free);
    expect(tools).not.toBe(web);
    // Negative control: an equal policy and no policy are each stable.
    expect(await run(policy({ toolsOff: true }))).toBe(tools);
    expect(await run()).toBe(free);
  });
});
