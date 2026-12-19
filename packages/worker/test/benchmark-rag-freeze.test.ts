// S3 PR A harness: RAG freeze (control 4). Written BEFORE the builder; the module under test
// (`sandbox/rag-mode.ts`) is imported dynamically so one missing module hides no other control.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { Database } from '@haive/database';
import { configService, ONBOARDING_TOOLING_SCHEMA_VERSION } from '@haive/shared';
import { resolveMcpSurface } from '../src/sandbox/mcp-surface.js';
import {
  prepareBenchmarkUnit,
  captureBenchmarkUnit,
  type BenchmarkProvider,
} from '../src/benchmark/prepare-unit.js';
import { frozenReadSetSchema, type FrozenReadSet } from '../src/benchmark/manifest-inputs.js';
import { readPreparation } from '../src/benchmark/capture.js';
import { createSeedReader, deriveUnitSeeds } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { authoredPacket } from './support/benchmark-authoring.js';
import {
  example,
  prepareCtx,
  replaceReads,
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

interface RagModeModule {
  ragMcpWired(ragMode: string | undefined | null): boolean;
  ragModeFromToolingMirror(mirror: unknown): string | undefined;
  ragModeOfToolingOutput(output: unknown): string | undefined;
  assertRagModeMatchesTooling(ragMode: string | undefined, mirror: unknown): void;
}
// A variable specifier keeps vite from failing the whole file while the module does not exist yet.
const RAG_MODE_MODULE = fileURLToPath(new URL('../src/sandbox/rag-mode.ts', import.meta.url));
const ragMode = async () => (await import(/* @vite-ignore */ RAG_MODE_MODULE)) as RagModeModule;

const mirror = (mode: unknown, schemaVersion: unknown = ONBOARDING_TOOLING_SCHEMA_VERSION) => ({
  schemaVersion,
  tooling: { ragMode: mode },
});
// The base runtime schema is strict, so the field can only be sent once the contract adds it.
const contractHasRagMode = () => 'ragMode' in frozenReadSetSchema.shape.runtime.shape;
// The shared example fixture already carries ragMode 'internal', so an undefined mode removes it.
const withRagMode = (readSet: FrozenReadSet, mode: unknown, force = false): FrozenReadSet => {
  if (!force && !contractHasRagMode()) return readSet;
  const { ragMode: _fixture, ...runtime } = readSet.runtime as FrozenReadSet['runtime'] & {
    ragMode?: unknown;
  };
  return {
    ...readSet,
    runtime: mode === undefined ? runtime : { ...runtime, ragMode: mode },
  } as FrozenReadSet;
};

async function v2Capture(
  stepId: string,
  mode: unknown,
  ctx: ReturnType<typeof prepareCtx> & { provider: BenchmarkProvider } = prepareCtx(),
  force = false,
) {
  const { args } = await example(stepId);
  return captureBenchmarkUnit(
    {
      packId: args.packId,
      provenance: args.provenance,
      readSet: withRagMode(args.readSet, mode, force),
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
    },
    ctx,
  );
}
async function refusal(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    return String((error as Error).message);
  }
  return '<<not refused>>';
}
const ragEnabled = (r: { prepared: { phaseArgs: { request: unknown } } }) =>
  (r.prepared.phaseArgs.request as { mcpSurface: { rag: { enabled: boolean } } }).mcpSurface.rag
    .enabled;

describe('[control 4] rag-mode pure predicates (module absent at base)', () => {
  it('[control 4] ragMcpWired: internal/external/ddev wire, none/absent/empty do not', async () => {
    const { ragMcpWired } = await ragMode();
    for (const mode of ['internal', 'external', 'ddev']) expect(ragMcpWired(mode)).toBe(true);
    for (const mode of ['none', undefined, null, '']) expect(ragMcpWired(mode)).toBe(false);
    // Negative control: the table is not a constant.
    expect(ragMcpWired('internal')).not.toBe(ragMcpWired('none'));
  });
  it('[control 4] ragModeFromToolingMirror decodes only the current schema version', async () => {
    const { ragModeFromToolingMirror } = await ragMode();
    expect(ragModeFromToolingMirror(mirror('internal'))).toBe('internal');
    expect(ragModeFromToolingMirror(mirror('none'))).toBe('none');
    expect(
      ragModeFromToolingMirror(mirror('internal', ONBOARDING_TOOLING_SCHEMA_VERSION + 1)),
    ).toBe(undefined);
    expect(ragModeFromToolingMirror({ tooling: { ragMode: 'internal' } })).toBe(undefined);
    expect(ragModeFromToolingMirror({ schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION })).toBe(
      undefined,
    );
    expect(ragModeFromToolingMirror(null)).toBe(undefined);
    expect(ragModeFromToolingMirror(undefined)).toBe(undefined);
  });
  it('[control 4] ragModeOfToolingOutput reads tooling.ragMode of a step output', async () => {
    const { ragModeOfToolingOutput } = await ragMode();
    expect(ragModeOfToolingOutput({ tooling: { ragMode: 'none' } })).toBe('none');
    expect(ragModeOfToolingOutput({ tooling: {} })).toBe(undefined);
    expect(ragModeOfToolingOutput(null)).toBe(undefined);
    expect(ragModeOfToolingOutput({ ragMode: 'none' })).toBe(undefined);
  });
  it('[control 4] assertRagModeMatchesTooling refuses every disagreement and accepts a match', async () => {
    const { assertRagModeMatchesTooling } = await ragMode();
    const phrase = 'Frozen ragMode disagrees with seeded onboarding tooling';
    expect(() => assertRagModeMatchesTooling('internal', mirror('none'))).toThrow(phrase);
    expect(() => assertRagModeMatchesTooling('none', mirror('internal'))).toThrow(phrase);
    expect(() => assertRagModeMatchesTooling('internal', null)).toThrow(phrase);
    expect(() => assertRagModeMatchesTooling('internal', undefined)).toThrow(phrase);
    expect(() => assertRagModeMatchesTooling('internal', {})).toThrow(phrase);
    expect(() =>
      assertRagModeMatchesTooling(
        'internal',
        mirror('internal', ONBOARDING_TOOLING_SCHEMA_VERSION + 1),
      ),
    ).toThrow(phrase);
    expect(() => assertRagModeMatchesTooling('internal', mirror('internal'))).not.toThrow();
    expect(() => assertRagModeMatchesTooling('none', mirror('none'))).not.toThrow();
  });
});

describe('[control 4] production parity of the rag boolean', () => {
  const SECRET = 'a'.repeat(64);
  const MODES = [undefined, 'none', 'internal', 'external', 'ddev'] as const;
  function dbFor(tier: 'own-step' | 'mirror', mode: string | undefined): Database {
    const own = tier === 'own-step' && mode !== undefined ? { tooling: { ragMode: mode } } : {};
    const repo =
      tier === 'mirror' && mode !== undefined
        ? { onboardingTooling: mirror(mode) }
        : { onboardingTooling: null };
    return {
      query: {
        tasks: {
          findFirst: async () => ({ envTemplateId: null, repositoryId: 'repo-1', userId: 'u' }),
        },
        taskSteps: { findFirst: async () => ({ output: own }) },
        repositories: { findFirst: async () => repo },
      },
      select: () => ({
        from: () => ({
          innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
        }),
      }),
    } as unknown as Database;
  }
  beforeEach(() => {
    process.env.CONFIG_ENCRYPTION_KEY = SECRET;
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    vi.spyOn(configService, 'getNumber').mockImplementation(async (_k, fallback = 0) => fallback);
  });
  afterEach(() => {
    delete process.env.CONFIG_ENCRYPTION_KEY;
  });
  it.each(['own-step', 'mirror'] as const)(
    '[control 4] production %s tier: rag.enabled equals ragMcpWired(ragMode)',
    async (tier) => {
      const { ragMcpWired } = await ragMode();
      for (const mode of MODES) {
        const surface = await resolveMcpSurface(dbFor(tier, mode), 'task-1', true);
        expect(surface.rag.enabled).toBe(ragMcpWired(mode));
      }
      // Negative control: the surface really moves with the mode.
      const on = await resolveMcpSurface(dbFor(tier, 'internal'), 'task-1', true);
      const off = await resolveMcpSurface(dbFor(tier, 'none'), 'task-1', true);
      expect(on.rag.enabled).not.toBe(off.rag.enabled);
    },
  );
  it('[control 4] production surface today: absent and none disable, every other mode wires', async () => {
    const expected = { none: false, internal: true, external: true, ddev: true } as const;
    for (const tier of ['own-step', 'mirror'] as const) {
      const absent = await resolveMcpSurface(dbFor(tier, undefined), 'task-1', true);
      expect(absent.rag.enabled).toBe(false);
      for (const [mode, wired] of Object.entries(expected)) {
        const surface = await resolveMcpSurface(dbFor(tier, mode), 'task-1', true);
        expect(surface.rag.enabled).toBe(wired);
      }
    }
  });
  it('[control 4] the benchmark path yields the same boolean as production for internal and none', async () => {
    const { ragMcpWired } = await ragMode();
    for (const mode of ['internal', 'none'] as const) {
      const production = await resolveMcpSurface(dbFor('mirror', mode), 'task-1', true);
      const bench = await v2Capture('00-triage', mode, prepareCtx(), true);
      expect(ragEnabled(bench)).toBe(production.rag.enabled);
      expect(ragEnabled(bench)).toBe(ragMcpWired(mode));
    }
  });
});

describe('[control 4] prepare derives the rag surface from the frozen ragMode', () => {
  it('[control 4] ragMode none disables rag and changes the final prompt structurally', async () => {
    const internal = await v2Capture('00-triage', 'internal', prepareCtx(), true);
    const none = await v2Capture('00-triage', 'none', prepareCtx(), true);
    expect(ragEnabled(internal)).toBe(true);
    expect(ragEnabled(none)).toBe(false);
    expect(none.prepared.dispatchPlan.effectivePrompt).not.toBe(
      internal.prepared.dispatchPlan.effectivePrompt,
    );
    // The same builder prompt: only the delivered bytes differ.
    expect(none.prepared.sourcePrompt).toBe(internal.prepared.sourcePrompt);
    const replay = await prepareBenchmarkUnit(none.ref, prepareCtx());
    expect(
      (replay.phaseArgs.request as { mcpSurface: { rag: { enabled: boolean } } }).mcpSurface.rag
        .enabled,
    ).toBe(false);
  });
  it('[control 4] a legacy preparation (no ragMode) keeps today bytes: rag enabled', async () => {
    const { ref } = await example('00-triage');
    // The fixture must be the real legacy shape, with no frozen ragMode to read.
    expect('ragMode' in readPreparation(ref).readSet.runtime).toBe(false);
    const replay = await prepareBenchmarkUnit(ref, prepareCtx());
    expect(
      (replay.phaseArgs.request as { mcpSurface: { rag: { enabled: boolean } } }).mcpSurface.rag
        .enabled,
    ).toBe(true);
  });
  it('[control 4] a legacy preparation that does carry ragMode follows it', async () => {
    const run = async (mode: 'internal' | 'none') => {
      const { ref, reads } = await example('00-triage');
      replaceReads(ref, withRagMode(reads, mode, true));
      const replay = await prepareBenchmarkUnit(ref, prepareCtx());
      return {
        enabled: (replay.phaseArgs.request as { mcpSurface: { rag: { enabled: boolean } } })
          .mcpSurface.rag.enabled,
        prompt: replay.dispatchPlan.effectivePrompt,
      };
    };
    const none = await run('none');
    const internal = await run('internal');
    expect(none.enabled).toBe(false);
    expect(none.prompt).not.toBe(internal.prompt);
    // Negative control: the same path with an explicit internal keeps rag on.
    expect(internal.enabled).toBe(true);
  });
  it('[control 4] a v2 capture is refused without runtime.ragMode and with an unsupported value', async () => {
    // Absent: today this passes (nothing requires the fact), after the contract it is refused.
    expect(await refusal(v2Capture('00-triage', undefined, prepareCtx(), true))).toMatch(/ragMode/);
    // Unsupported: benchmark retrieval models no external/ddev index.
    expect(await refusal(v2Capture('00-triage', 'external', prepareCtx(), true))).toMatch(
      /ragMode/,
    );
    // Negative controls: both supported values are accepted by the same path.
    await expect(v2Capture('00-triage', 'internal', prepareCtx(), true)).resolves.toBeDefined();
    await expect(v2Capture('00-triage', 'none', prepareCtx(), true)).resolves.toBeDefined();
  });
});

describe('[control 4] seeded onboarding tooling', () => {
  const seeds = () => {
    const p = authoredPacket();
    return deriveUnitSeeds(decodeAuthoring(p.authoring, p), 'implement-a');
  };
  const tooling = (seed: ReturnType<typeof seeds>) =>
    (seed.repository as { onboardingTooling?: unknown }).onboardingTooling;
  const tampered = (value: unknown) =>
    ({ ...seeds(), repository: { ...seeds().repository, onboardingTooling: value } }) as never;
  it('[control 4] deriveUnitSeeds seeds a mirror that decodes to internal', async () => {
    const { ragModeFromToolingMirror } = await ragMode();
    expect(ragModeFromToolingMirror(tooling(seeds()))).toBe('internal');
    // Negative control: a mirror with a different mode does not decode to internal.
    expect(ragModeFromToolingMirror(mirror('none'))).not.toBe('internal');
  });
  it('[control 4] createSeedReader refuses a seed that is not internal or none', async () => {
    const phrase = 'Unsupported seeded repository ragMode';
    for (const bad of [
      mirror('external'),
      mirror('ddev'),
      mirror('internal', ONBOARDING_TOOLING_SCHEMA_VERSION + 1),
      { schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION },
      null,
    ])
      expect(await refusal(createSeedReader(tampered(bad)))).toContain(phrase);
    // Negative controls: the supported pair is accepted.
    await expect(createSeedReader(tampered(mirror('internal')))).resolves.toBeDefined();
    await expect(createSeedReader(tampered(mirror('none')))).resolves.toBeDefined();
  });
});
