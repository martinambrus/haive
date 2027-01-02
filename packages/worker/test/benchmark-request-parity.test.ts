// S3 PR A request-parity controls: the benchmark's prepared DispatchRequest against the request
// production builds for the same unit, computed by the frozen oracle in
// support/dispatch-request-baseline.ts from independent inputs (step spec, hand-written frozen
// decisions). Red wherever the benchmark diverges from production at 58ac1825a.
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEMPLATE_PERSONA_MARKER_PATTERN } from '@haive/shared/modularity';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import {
  agentIsolationApplies,
  resolveDispatch,
  type DispatchPlan,
  type DispatchRequest,
} from '../src/orchestrator/dispatcher.js';
import { disabledSelection } from '../src/orchestrator/house-rules.js';
import { emptyMcpSurface } from '../src/sandbox/mcp-surface.js';
import { sandboxToolchainBlock } from '../src/sandbox/toolchain-prompt.js';
import { appendTerseness } from '../src/step-engine/terseness-context.js';
import { sealPersonaMarkers } from '../src/step-engine/persona-seal.js';
import {
  augmentSingletonPrompt,
  breakAugmentationMarkers,
} from '../src/step-engine/dispatch-preparation.js';
import {
  deliveryHash,
  prepareBenchmarkUnit,
  type PrepareContext,
} from '../src/benchmark/prepare-unit.js';
import { readPreparation } from '../src/benchmark/capture.js';
import type { FrozenReadSet } from '../src/benchmark/manifest-inputs.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { codeReviewStep } from '../src/step-engine/steps/workflow/08c-code-review.js';
import { planBuildStep } from '../src/step-engine/steps/plan/01-plan-build.js';
import { baselineSingleton, baselineMining } from './support/dispatch-baseline.js';
import {
  baselineMiningRequest,
  baselineNeutralise,
  baselineResolved,
  baselineSingletonRequest,
  type BaselineDecisions,
  type BaselineLlmSpec,
} from './support/dispatch-request-baseline.js';
import {
  example,
  prepareCtx,
  provider,
  replaceReads,
} from './support/benchmark-capture-example.js';

// vi.mock blocks cannot be imported: same offline header as benchmark-capture.test.ts.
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

/* ------------------------------------------------------------------------------------------ */
/* The four units and their independent truth                                                  */
/* ------------------------------------------------------------------------------------------ */

interface Unit {
  stepId: string;
  mining: boolean;
  /** Hand-written from the step spec: the unit's MCP narrowing is rag_only. */
  ragOnly: boolean;
  /** Hand-written: houseRulesFor(stepId, seat ?? 'default') at 58ac1825a. */
  houseRules: DispatchRequest['houseRules'];
  /** The detect field that carries free text into the prompt. */
  markerField: string;
}
const UNITS: Unit[] = [
  {
    stepId: '00-triage',
    mining: false,
    ragOnly: false,
    houseRules: undefined,
    markerField: 'description',
  },
  {
    stepId: '07-phase-2-implement',
    mining: false,
    ragOnly: false,
    houseRules: { mode: 'write' },
    markerField: 'taskBrief',
  },
  {
    stepId: '08c-code-review',
    mining: true,
    ragOnly: true,
    houseRules: { mode: 'review', findings: true },
    markerField: 'taskBrief',
  },
  {
    stepId: '01-plan-build',
    mining: true,
    ragOnly: true,
    houseRules: undefined,
    markerField: 'repoName',
  },
];
const specOf = (u: Unit) =>
  (u.stepId === '00-triage'
    ? triageStep.llm
    : u.stepId === '07-phase-2-implement'
      ? phase2ImplementStep.llm
      : u.stepId === '08c-code-review'
        ? codeReviewStep.agentMining
        : planBuildStep.agentMining)!;

type Prepared = Awaited<ReturnType<typeof prepareBenchmarkUnit>>;
type Toolchain = FrozenReadSet['runtime']['toolchain'];

/** Drops undefined-valued keys and snapshotWorkspace, on both sides. */
function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value && typeof value === 'object' && !(value instanceof Date))
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k, v]) => v !== undefined && k !== 'snapshotWorkspace')
        .map(([k, v]) => [k, norm(v)]),
    );
  return value;
}
const pick = (request: object, keys: readonly string[]) =>
  norm(Object.fromEntries(keys.map((k) => [k, (request as Record<string, unknown>)[k]])));

async function baselineAugmentation(source: string, mining: boolean, terseness: string) {
  const terse = async (p: string) => appendTerseness(p, terseness);
  const same = async (_db: unknown, _task: unknown, p: string) => p;
  return mining
    ? baselineMining({ prompt: source }, '', null, {}, same, terse)
    : baselineSingleton(
        source,
        { attachmentContext: undefined, metadata: { id: 'fixture' } },
        {},
        {},
        null,
        async () => {},
        same,
        same,
        async (_db: unknown, _task: unknown, _step: unknown, p: string) => p,
        terse,
        breakAugmentationMarkers,
      );
}

interface OracleOptions {
  worktreeGitBoundary?: boolean;
  toolchain?: Toolchain | undefined;
  agentRulesInjection?: boolean;
  agentIsolation?: boolean;
  houseRules?: DispatchRequest['houseRules'];
  instructionsNameAgentPath?: boolean;
}

/** Production's pipeline for the unit, frozen: caller literal, then the task-aware layer, then the
 *  second pass's isolation verdict, then the pure resolver. */
async function oracle(
  unit: Unit,
  prepared: Prepared,
  reads: FrozenReadSet,
  ctx: PrepareContext,
  o: OracleOptions = {},
) {
  const providers = prepared.phaseArgs.request.providers;
  const pid = providers[0]!.id;
  const offer = prepared.phaseArgs.offer;
  // The prepared source is at rest (canonical); production hands the resolver the sealed form.
  const sourcePrompt = sealPersonaMarkers(prepared.sourcePrompt);
  const prompt = await baselineAugmentation(sourcePrompt, unit.mining, reads.config.terseness);
  const common = {
    stepId: unit.stepId,
    prompt,
    steeringRequested: false,
    workspacePath: ctx.repositoryAnchor,
    preferredEffort: ctx.effortLevel ?? null,
  };
  const partial = unit.mining
    ? baselineMiningRequest({
        ...common,
        dispatch: offer!,
        spec: specOf(unit) as never,
      })
    : baselineSingletonRequest({
        ...common,
        basePrompt: sourcePrompt,
        llmSpec: specOf(unit) as unknown as BaselineLlmSpec,
      });
  const houseRules = 'houseRules' in o ? o.houseRules : unit.houseRules;
  const toolchain = 'toolchain' in o ? o.toolchain : reads.runtime.toolchain;
  const decisions: BaselineDecisions = {
    snapshotWorkspace: null,
    lspState: { ready: { [pid]: false }, composedProviderIds: null },
    worktreeGitBoundary: o.worktreeGitBoundary ?? reads.runtime.worktreeGitBoundary,
    mcpSurface: {
      ...emptyMcpSurface(),
      hasGitDirectory: !unit.ragOnly,
      ragOnly: unit.ragOnly,
      rag: { enabled: true, apiUrl: '', token: '' },
    },
    globalKb: { digest: { entries: [], omitted: 0, scanSaturated: false } },
    appReach: null,
    appServesOtherTree: false,
    sandboxToolchain: toolchain ? { [pid]: toolchain } : {},
    codexAppServer: null,
    hasRepo: true,
    agentIsolation: o.agentIsolation ?? reads.rules.isolation,
    agentRulesInjection: o.agentRulesInjection ?? reads.rules.injection,
    houseRuleSelection: disabledSelection(),
  };
  const request = baselineResolved(
    { providers, preferredProviderId: pid, ...partial, houseRules } as DispatchRequest,
    decisions,
  );
  if (agentIsolationApplies(request))
    request.instructionsNameAgentPath = o.instructionsNameAgentPath;
  return { request, plan: resolveDispatch(request), prompt };
}

/** Replays a unit with a changed frozen read set (legacy replay: no baseline-prompt comparison, so
 *  the adapted text is whatever the production resolver produces for the changed decisions). */
async function prepare(
  unit: Unit,
  change: (reads: FrozenReadSet, ctx: PrepareContext) => void = () => {},
  overrides: Record<string, unknown> = {},
) {
  const { ref, reads } = await example(unit.stepId, false, overrides);
  const ctx: PrepareContext = { ...prepareCtx() };
  change(reads, ctx);
  replaceReads(ref, reads);
  const prepared = await prepareBenchmarkUnit(ref, ctx);
  const scan = readPreparation(ref).instructionScans.find((s) => s.provider === ctx.provider.name);
  return { prepared, reads, ctx, scan };
}

/** The fields the decision variants vary, plus the bytes that reach the CLI. */
const DECISION_KEYS = [
  'worktreeGitBoundary',
  'sandboxToolchain',
  'agentRulesInjection',
  'agentIsolation',
  'instructionsNameAgentPath',
  'houseRules',
  'houseRuleSelection',
] as const;
function expectSameDecisions(prepared: Prepared, expected: Awaited<ReturnType<typeof oracle>>) {
  expect(pick(prepared.phaseArgs.request, DECISION_KEYS)).toEqual(
    pick(expected.request, DECISION_KEYS),
  );
  expect(prepared.dispatchPlan.effectivePrompt).toBe(expected.plan.effectivePrompt);
  expect(deliveryHash(prepared.dispatchPlan)).toBe(deliveryHash(expected.plan));
}

/* ------------------------------------------------------------------------------------------ */
/* A. request golden                                                                           */
/* ------------------------------------------------------------------------------------------ */

describe('benchmark request parity', () => {
  describe.each(UNITS)('$stepId', (unit) => {
    it(`[control 1] prepares the request production builds for ${unit.stepId}`, async () => {
      const { prepared, reads, ctx } = await prepare(unit);
      const expected = await oracle(unit, prepared, reads, ctx);
      expect(norm(prepared.phaseArgs.request)).toEqual(norm(expected.request));
      expect(prepared.dispatchPlan.effectivePrompt).toBe(expected.plan.effectivePrompt);
      expect(deliveryHash(prepared.dispatchPlan)).toBe(deliveryHash(expected.plan));
    });

    it(`[control 1] the golden is sensitive: a mutated oracle input differs (${unit.stepId})`, async () => {
      const { prepared, reads, ctx } = await prepare(unit);
      const expected = await oracle(unit, prepared, reads, ctx, {
        worktreeGitBoundary: !reads.runtime.worktreeGitBoundary,
      });
      expect(norm(prepared.phaseArgs.request)).not.toEqual(norm(expected.request));
      expect(prepared.dispatchPlan.effectivePrompt).not.toBe(expected.plan.effectivePrompt);
    });

    /* B. markers */
    it(`[control 2] leaves no template persona marker in the ${unit.stepId} request or plan`, async () => {
      const real = '[[HAIVE_TEMPLATE_PERSONA:peer-reviewer]]';
      const unknown = '[[HAIVE_TEMPLATE_PERSONA:zz-unknown-persona]]';
      const { prepared, reads, ctx } = await prepare(unit, () => {}, {
        [unit.markerField]: `before ${real} middle ${unknown} after`,
      });
      // Not vacuous: the builder really carries both markers into the prompt.
      const broken = (m: string) => m.replace('[[', '[[ ');
      // (The at-rest source prompt holds the broken form for every unit: 08c breaks its text fields
      // itself, and the unseal breaks the raw channel of the others.)
      const visible = [real, unknown].map(broken);
      for (const text of visible) expect(prepared.sourcePrompt).toContain(text);
      const survivors = (text: string) =>
        [...text.matchAll(new RegExp(TEMPLATE_PERSONA_MARKER_PATTERN.source, 'g'))].length;
      const request = prepared.phaseArgs.request;
      if (request.input.kind !== 'prompt') throw new Error('Expected a prompt input');
      expect(survivors(request.input.prompt)).toBe(0);
      expect(survivors(prepared.dispatchPlan.effectivePrompt!)).toBe(0);
      const expected = await oracle(unit, prepared, reads, ctx);
      const raw = await baselineAugmentation(
        sealPersonaMarkers(prepared.sourcePrompt),
        unit.mining,
        reads.config.terseness,
      );
      expect(raw).toContain(broken(real));
      const neutralised = baselineNeutralise({ input: { kind: 'prompt', prompt: raw } as never });
      if (neutralised.kind !== 'prompt') throw new Error('Expected a prompt input');
      expect(neutralised.prompt).toContain(broken(real));
      expect(request.input.prompt).toBe(neutralised.prompt);
      expect(prepared.dispatchPlan.effectivePrompt).toBe(expected.plan.effectivePrompt);
      expect(deliveryHash(prepared.dispatchPlan)).toBe(deliveryHash(expected.plan));
    });
  });

  it('[control 2] augmentation text is still broken while the template stays verbatim', async () => {
    const template = 'Task [[HAIVE_TEMPLATE_PERSONA:x]] text';
    const quoted = '[[HAIVE_TEMPLATE_PERSONA:y]]';
    const result = await augmentSingletonPrompt(
      template,
      {
        attachments: true,
        expand: async () => {},
        attach: async (p) => `${quoted} attached\n${p}`,
        ledger: async (p) => p,
        guidance: async (p) => `${p}\nlearned ${quoted}`,
        terseness: async (p) => p,
      },
      ['x'],
    );
    expect(result).toBe(
      `[[ HAIVE_TEMPLATE_PERSONA:y]] attached\n${template}\nlearned [[ HAIVE_TEMPLATE_PERSONA:y]]`,
    );
  });

  /* C. decision parity */
  describe.each(UNITS)('decisions: $stepId', (unit) => {
    it.each([false, true])(
      `[control 3] worktreeGitBoundary=%s matches production (${unit.stepId})`,
      async (boundary) => {
        const { prepared, reads, ctx } = await prepare(unit, (r) => {
          r.runtime.worktreeGitBoundary = boundary;
        });
        const expected = await oracle(unit, prepared, reads, ctx);
        expectSameDecisions(prepared, expected);
        const flipped = await oracle(unit, prepared, reads, ctx, {
          worktreeGitBoundary: !boundary,
        });
        expect(flipped.plan.effectivePrompt).not.toBe(prepared.dispatchPlan.effectivePrompt);
      },
    );

    it.each<[string, (r: FrozenReadSet) => void]>([
      ['null', (r) => (r.runtime.toolchain = null)],
      [
        'found',
        (r) => (r.runtime.toolchain = { imageId: r.runtime.image, php: 'found', version: '8.3.0' }),
      ],
    ])(`[control 3] toolchain %s matches production (${unit.stepId})`, async (name, change) => {
      const { prepared, reads, ctx } = await prepare(unit, (r) => change(r));
      const expected = await oracle(unit, prepared, reads, ctx);
      expectSameDecisions(prepared, expected);
      const withFact = sandboxToolchainBlock(prepared.dispatchPlan.effectivePrompt!);
      expect(withFact !== null).toBe(name === 'found');
      if (name === 'found') {
        const without = await oracle(unit, prepared, reads, ctx, { toolchain: null });
        expect(without.plan.effectivePrompt).not.toBe(prepared.dispatchPlan.effectivePrompt);
      }
    });

    it(`[control 3] an absent toolchain key and an explicit null fact deliver the same bytes (${unit.stepId})`, async () => {
      const { prepared, reads, ctx } = await prepare(unit);
      const expected = await oracle(unit, prepared, reads, ctx);
      const pid = prepared.phaseArgs.request.providers[0]!.id;
      const explicit = resolveDispatch({ ...expected.request, sandboxToolchain: { [pid]: null } });
      expect(prepared.phaseArgs.request.sandboxToolchain).toEqual({});
      expect(deliveryHash(prepared.dispatchPlan)).toBe(deliveryHash(explicit));
    });

    it.each([false, true])(
      `[control 3] agent rules injection=%s matches production (${unit.stepId})`,
      async (injection) => {
        const { prepared, reads, ctx } = await prepare(unit, (r, c) => {
          r.rules.injection = injection;
          r.rules.provider = 'FIXTURE_PROVIDER_RULES';
          c.provider = { ...c.provider, rulesContent: 'FIXTURE_PROVIDER_RULES' };
        });
        const expected = await oracle(unit, prepared, reads, ctx);
        expectSameDecisions(prepared, expected);
        expect(prepared.dispatchPlan.effectivePrompt!.includes('FIXTURE_PROVIDER_RULES')).toBe(
          injection,
        );
        const flipped = await oracle(unit, prepared, reads, ctx, {
          agentRulesInjection: !injection,
        });
        expect(flipped.plan.effectivePrompt).not.toBe(prepared.dispatchPlan.effectivePrompt);
      },
    );

    it.each([false, true])(
      `[control 3] agent isolation=%s matches production (${unit.stepId})`,
      async (isolation) => {
        const { prepared, reads, ctx, scan } = await prepare(unit, (r) => {
          r.rules.isolation = isolation;
        });
        const expected = await oracle(unit, prepared, reads, ctx, {
          instructionsNameAgentPath: scan?.namesAgentPath,
        });
        expectSameDecisions(prepared, expected);
        const flipped = await oracle(unit, prepared, reads, ctx, {
          agentIsolation: !isolation,
          instructionsNameAgentPath: scan?.namesAgentPath,
        });
        // Isolation only changes delivery for a read-only dispatch; the negative control holds for
        // those, and the file-writing unit must be indifferent either way.
        const writes = unit.stepId === '07-phase-2-implement';
        expect(deliveryHash(flipped.plan) !== deliveryHash(prepared.dispatchPlan)).toBe(!writes);
      },
    );

    it(`[control 3] house-rules seat matches production (${unit.stepId})`, async () => {
      const { prepared, reads, ctx } = await prepare(unit);
      expect(norm(prepared.phaseArgs.request.houseRules)).toEqual(norm(unit.houseRules));
      const expected = await oracle(unit, prepared, reads, ctx);
      expectSameDecisions(prepared, expected);
      const wrong = await oracle(unit, prepared, reads, ctx, {
        houseRules: unit.houseRules ? undefined : { mode: 'write' },
      });
      expect(norm(wrong.request.houseRules)).not.toEqual(
        norm(prepared.phaseArgs.request.houseRules),
      );
    });
  });

  /* D. denials */
  const adapterName = { ...provider, name: 'claude-code' as const };
  const denialArgs = (plan: DispatchPlan) => {
    const args = cliSpec(plan).args;
    const at = args.indexOf('--disallowedTools');
    return at < 0 ? [] : args.slice(at + 1);
  };

  describe.each(UNITS)('denials: $stepId', (unit) => {
    it(`[control 3] benchmark carries no Agent denial unless the production set names the step (${unit.stepId})`, async () => {
      const { prepared } = await prepare(unit, (_r, c) => {
        c.provider = adapterName;
      });
      expect(prepared.phaseArgs.request.invokeOpts.disallowedTools).toBeUndefined();
      expect(denialArgs(prepared.dispatchPlan)).not.toContain('Agent');
    });

    it(`[control 3] consults the production sub-agent denial set (${unit.stepId})`, async () => {
      const modulePath = '../src/step-engine/dispatch-request.js';
      const { SUBAGENT_DISALLOWED_STEP_IDS } = (await import(/* @vite-ignore */ modulePath)) as {
        SUBAGENT_DISALLOWED_STEP_IDS: Set<string>;
      };
      SUBAGENT_DISALLOWED_STEP_IDS.add(unit.stepId);
      try {
        const { prepared } = await prepare(unit, (_r, c) => {
          c.provider = adapterName;
        });
        expect(prepared.phaseArgs.request.invokeOpts.disallowedTools).toEqual(['Agent']);
        expect(denialArgs(prepared.dispatchPlan)).toContain('Agent');
      } finally {
        SUBAGENT_DISALLOWED_STEP_IDS.delete(unit.stepId);
      }
    });

    it(`[control 3] merges a text-only model's vision denial identically to production (${unit.stepId})`, async () => {
      const { prepared, reads, ctx } = await prepare(unit, (_r, c) => {
        c.provider = adapterName;
      });
      // The benchmark never learns model limits of its own.
      expect(prepared.phaseArgs.request.providers[0]!.modelLimits).toBeNull();
      const expected = await oracle(unit, prepared, reads, ctx);
      const textOnly = <R extends DispatchRequest>(r: R, denied: string[]): R => ({
        ...r,
        providers: r.providers.map((p) => ({
          ...p,
          modelLimits: {
            model: p.model ?? '',
            learnedAt: '2026-12-16T00:00:00.000Z',
            vision: false as const,
          },
        })),
        invokeOpts: { ...r.invokeOpts, disallowedTools: denied },
      });
      for (const denied of [[], ['Agent']]) {
        const bench = resolveDispatch(textOnly(prepared.phaseArgs.request, denied));
        const prod = resolveDispatch(textOnly(expected.request, denied));
        expect(denialArgs(bench)).toEqual([...denied, 'mcp__chrome-devtools__take_screenshot']);
        expect(denialArgs(bench)).toEqual(denialArgs(prod));
        expect(bench.effectivePrompt).toBe(prod.effectivePrompt);
      }
    });
  });
});

/* ------------------------------------------------------------------------------------------ */
/* E. structural guards                                                                        */
/* ------------------------------------------------------------------------------------------ */

const srcUrl = (rel: string) => new URL(`../src/${rel}`, import.meta.url);
const parse = (rel: string) =>
  ts.createSourceFile(rel, readFileSync(srcUrl(rel), 'utf8'), ts.ScriptTarget.Latest, true);
function importedNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const s of source.statements)
    if (ts.isImportDeclaration(s) && s.importClause?.namedBindings) {
      const b = s.importClause.namedBindings;
      if (ts.isNamedImports(b))
        for (const e of b.elements) names.add((e.propertyName ?? e.name).text);
    }
  return names;
}
function callNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) names.add(n.expression.text);
    ts.forEachChild(n, visit);
  };
  visit(source);
  return names;
}
function declaredNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const s of source.statements) {
    if (ts.isFunctionDeclaration(s) && s.name) names.add(s.name.text);
    if (ts.isVariableStatement(s))
      for (const d of s.declarationList.declarations)
        if (ts.isIdentifier(d.name)) names.add(d.name.text);
  }
  return names;
}
const LIVE_RESOLVERS = [
  'resolveTaskDispatch',
  'resolveMcpSurface',
  'lspDispatchState',
  'resolveGlobalKbContext',
  'selectForDispatch',
  'resolveAppReach',
  'resolveCodexAppServerVerdicts',
  'ensureCodexAppServerVerdict',
  'resolveDispatchSandboxToolchain',
  'resolveRagMcpConfig',
];

describe('request single source (structural)', () => {
  it.each(['benchmark/prepare-unit.ts', 'orchestrator/dispatch-decisions.ts'])(
    '[control 3] %s imports no live decision resolver',
    (rel) => {
      if (!existsSync(srcUrl(rel))) return; // dispatch-decisions.ts arrives with the builder
      const imported = importedNames(parse(rel));
      expect(LIVE_RESOLVERS.filter((n) => imported.has(n))).toEqual([]);
    },
  );

  it('[control 3] step-runner and the benchmark build their request from the shared builders', () => {
    for (const rel of ['step-engine/step-runner.ts', 'benchmark/prepare-unit.ts']) {
      const source = parse(rel);
      const imported = importedNames(source);
      const called = callNames(source);
      for (const name of ['llmRequestFields', 'miningRequestFields']) {
        expect(imported.has(name), `${rel} imports ${name}`).toBe(true);
        expect(called.has(name), `${rel} calls ${name}`).toBe(true);
      }
      const declared = declaredNames(source);
      expect(declared.has('miningDisallowedTools'), `${rel} defines miningDisallowedTools`).toBe(
        false,
      );
      expect(
        declared.has('SUBAGENT_DISALLOWED_STEP_IDS'),
        `${rel} defines SUBAGENT_DISALLOWED_STEP_IDS`,
      ).toBe(false);
    }
    const builders = 'step-engine/dispatch-request.ts';
    expect(existsSync(srcUrl(builders))).toBe(true);
    const source = parse(builders);
    const declaredHere = declaredNames(source);
    for (const name of [
      'llmRequestFields',
      'miningRequestFields',
      'miningDisallowedTools',
      'SUBAGENT_DISALLOWED_STEP_IDS',
    ])
      expect(declaredHere.has(name), `${builders} declares ${name}`).toBe(true);
    expect(callNames(source).has('miningDisallowedTools')).toBe(true);
  });

  it('[control 3] the dispatcher and the benchmark share one task-decision applier', () => {
    const dispatcher = parse('orchestrator/dispatcher.ts');
    expect(callNames(dispatcher).has('applyTaskDecisions')).toBe(true);
    expect(declaredNames(dispatcher).has('neutraliseUnresolvedTemplateMarkers')).toBe(false);
    expect(callNames(parse('benchmark/prepare-unit.ts')).has('applyTaskDecisions')).toBe(true);
  });

  /** Direct keys of a resolveTaskDispatch object literal: spread builder results are not counted,
   *  `...(cond ? {k: v} : {})` counts its inner keys. */
  function inlineKeys(literal: ts.ObjectLiteralExpression): string[] {
    const keys: string[] = [];
    const fromLiteral = (o: ts.ObjectLiteralExpression) => {
      for (const p of o.properties) {
        if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
          keys.push(p.name.getText());
        else if (ts.isSpreadAssignment(p)) fromSpread(p.expression);
      }
    };
    const fromSpread = (e: ts.Expression) => {
      if (ts.isParenthesizedExpression(e)) return fromSpread(e.expression);
      if (ts.isConditionalExpression(e)) {
        for (const branch of [e.whenTrue, e.whenFalse]) {
          const inner = ts.isParenthesizedExpression(branch) ? branch.expression : branch;
          if (ts.isObjectLiteralExpression(inner)) fromLiteral(inner);
        }
      }
    };
    fromLiteral(literal);
    return keys.sort();
  }
  function dispatchLiteralIn(functionName: string): ts.ObjectLiteralExpression {
    const source = parse('step-engine/step-runner.ts');
    let found: ts.ObjectLiteralExpression | undefined;
    const visit = (n: ts.Node, inside: boolean): void => {
      const here = inside || (ts.isFunctionDeclaration(n) && n.name?.text === functionName);
      if (
        here &&
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === 'resolveTaskDispatch'
      ) {
        const third = n.arguments[2];
        if (third && ts.isObjectLiteralExpression(third)) found = third;
      }
      ts.forEachChild(n, (c) => visit(c, here));
    };
    visit(source, false);
    if (!found) throw new Error(`No resolveTaskDispatch literal in ${functionName}`);
    return found;
  }
  it('[control 3] the singleton caller keeps only its own keys inline', () => {
    expect(inlineKeys(dispatchLiteralIn('resolveLlmPhase'))).toEqual(
      [
        // The claims grant (T1097) comes from the live step row and epoch. `claimDispatch`
        // returns undefined while a benchmark prepares the dispatch, so no benchmark request
        // carries it and the shared request seam has nothing to hold.
        'claimDispatch',
        'providers',
        'preferredProviderId',
        'savedPreference',
        'promptBudget',
        'customTools',
        'requiresMcp',
        'integrations',
        'promptStepPersonaIds',
        'houseRules',
        // Claim notices ride only on workflow prompts; benchmark preparation never carries one.
        'claimDispatch',
        'hasClaimNotices',
      ].sort(),
    );
  });
  it('[control 3] the mining caller keeps only its own keys inline', () => {
    expect(inlineKeys(dispatchLiteralIn('dispatchMiningAgents'))).toEqual(
      [
        'providers',
        'preferredProviderId',
        'savedPreference',
        'promptBudget',
        'snapshotRef',
        'baseSnapshotRef',
        'integrations',
        'houseRules',
      ].sort(),
    );
  });
});
