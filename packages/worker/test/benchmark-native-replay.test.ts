import { legacyRuntimeArgs } from './support/benchmark-enforcement-fake.js';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import { STEP_ROLES } from '@haive/shared/step-outputs';
import { runBenchCommand, type BenchDeps } from '../src/benchmark/bench-commands.js';
import { productionBenchDeps } from '../src/benchmark/bench-runtime.js';
import { publishPack } from '../src/benchmark/publish-pack.js';
import { buildPlan } from '../src/benchmark/bench-plan.js';
import {
  NATIVE_PARSER_BUILD,
  nativeReplayDeps,
  parseNativeAnswer,
} from '../src/benchmark/native-replay.js';
import type { ReplayFixture } from '../src/benchmark/replay.js';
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

// The synthetic pack's grading key never passes the grader gate (same hoist as the bench-commands test).
vi.mock('@haive/module-benchmarks/graders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@haive/module-benchmarks/graders')>();
  return { ...actual, checkPackGraderReadiness: () => ({ graderReady: true }) };
});
beforeEach(() => undefined);
afterEach(removeTempDirs);

const base = makePack().manifest.inputs.fixtures[0]!;
const fx = (stepId: string): ReplayFixture => ({ ...base, stepId }) as ReplayFixture;
const TRIAGE = fx('00-triage');
const PLAN = fx('01-plan-build');
const REVIEW = fx(STEP_ROLES.codeReview);
const IMPL = fx('07-phase-2-implement');

const triageObj = { recommended: 'quick_bugfix', rationale: 'small fix', confidence: 'high' };
const planObj = { ops: [], summary: 'final' };
const reviewObj = {
  verdict: 'REQUEST_CHANGES',
  findings: [
    {
      severity: 'high',
      path: 'src/a.ts',
      lines: '1-2',
      issue: 'bad',
      snippet: 'x',
      fix: 'y',
    },
  ],
  positives: [],
};
const implObj = { summary: 'did it', filesTouched: ['src/a.ts'], notes: 'n' };
const fence = (o: unknown) => '```json\n' + JSON.stringify(o) + '\n```';

describe('native parsers as the replay parser port', () => {
  it('returns the strict value of a fenced reply per step', () => {
    expect(parseNativeAnswer(TRIAGE, fence(triageObj))).toEqual(triageObj);
    expect(parseNativeAnswer(PLAN, fence(planObj))).toEqual(planObj);
    expect(parseNativeAnswer(REVIEW, fence(reviewObj))).toEqual(reviewObj);
    expect(parseNativeAnswer(IMPL, fence(implObj))).toEqual(implObj);
  });

  it('reads plain unfenced JSON and prose around a fence', () => {
    expect(parseNativeAnswer(TRIAGE, JSON.stringify(triageObj))).toEqual(triageObj);
    expect(parseNativeAnswer(PLAN, JSON.stringify(planObj))).toEqual(planObj);
    expect(parseNativeAnswer(REVIEW, JSON.stringify(reviewObj))).toEqual(reviewObj);
    expect(parseNativeAnswer(IMPL, JSON.stringify(implObj))).toEqual(implObj);
    const wrap = (o: unknown) => `Here is my answer.\n\n${fence(o)}\n\nHope that helps.`;
    expect(parseNativeAnswer(TRIAGE, wrap(triageObj))).toEqual(triageObj);
    expect(parseNativeAnswer(PLAN, wrap(planObj))).toEqual(planObj);
    expect(parseNativeAnswer(REVIEW, wrap(reviewObj))).toEqual(reviewObj);
    expect(parseNativeAnswer(IMPL, wrap(implObj))).toMatchObject({ filesTouched: ['src/a.ts'] });
  });

  it('keeps every field of an accepted implementation answer', () => {
    const rich = { ...implObj, environmentFindings: 'env', extra: { k: 1 } };
    expect(parseNativeAnswer(IMPL, fence(rich))).toEqual(rich);
    expect(parseNativeAnswer(IMPL, fence({ notes: 'no summary' }))).toBeNull();
  });

  it('takes the LAST patch-shaped block for the plan', () => {
    const draft = { ops: [], summary: 'draft' };
    const text = `${fence(draft)}\nCorrection, use this instead:\n${fence(planObj)}`;
    expect(parseNativeAnswer(PLAN, text)).toEqual(planObj);
  });

  it('answers null for a reply the native parser rejects', () => {
    const prose = 'I could not do this.';
    for (const f of [TRIAGE, PLAN, REVIEW, IMPL]) {
      expect(parseNativeAnswer(f, prose)).toBeNull();
      expect(parseNativeAnswer(f, '')).toBeNull();
    }
    expect(parseNativeAnswer(TRIAGE, fence({ recommended: 'nope' }))).toBeNull();
    expect(parseNativeAnswer(PLAN, fence({ other: 1 }))).toBeNull();
    expect(parseNativeAnswer(REVIEW, fence({ other: 1 }))).toBeNull();
    expect(parseNativeAnswer(IMPL, fence({ filesTouched: ['a'] }))).toBeNull();
  });

  it('refuses an unknown step as parser_unavailable', () => {
    expect(() => parseNativeAnswer(fx('99-unknown'), '{}')).toThrowError(
      expect.objectContaining({ code: 'parser_unavailable' }),
    );
  });

  it('pins the parse behaviour to NATIVE_PARSER_BUILD', () => {
    const corpus: [ReplayFixture, string][] = [
      [TRIAGE, fence(triageObj)],
      [
        TRIAGE,
        `prose ${JSON.stringify({ ...triageObj, plan_candidate: { reason: 'r', parts: ['a', 'b'] } })}`,
      ],
      [TRIAGE, fence({ recommended: 'nope' })],
      [PLAN, `${fence({ ops: [], summary: 'draft' })}\n${fence(planObj)}`],
      [PLAN, fence({ reply: 'only talk' })],
      [PLAN, 'nothing'],
      [REVIEW, fence(reviewObj)],
      [REVIEW, fence({ verdict: 'APPROVE', findings: [], positives: ['ok'] })],
      [REVIEW, fence({ nothing: 1 })],
      [IMPL, fence(implObj)],
      [IMPL, fence({ summary: 's', filesTouched: ['a', 3, 'b'] })],
      [IMPL, 'nothing'],
    ];
    const digest = sha256(canonicalJson(corpus.map(([f, a]) => parseNativeAnswer(f, a))));
    // Bump this constant TOGETHER with NATIVE_PARSER_BUILD on any parse-behaviour change.
    expect(NATIVE_PARSER_BUILD).toBe('native-parsers-v2');
    expect(digest).toBe('4a712fce4a76483051c556ca64b6b10b95f1b7b60b704e866234d2e920742d5d');
  });

  it('nativeReplayDeps carries the parser, the build identity and no apply port', () => {
    const deps = nativeReplayDeps();
    expect(deps.parseAnswer).toBe(parseNativeAnswer);
    expect(deps.builds).toMatchObject({ apply: null, parser: NATIVE_PARSER_BUILD });
    expect(deps.apply).toBeUndefined();
  });
});

describe('bench replay end to end', () => {
  async function world(answer: string) {
    const pack = makePack();
    const dir = tempDir();
    await publishPack(pack, { parent: dir, name: 'pack' }, { private: true });
    const input = makeInput(pack);
    writeFileSync(path.join(dir, 'input.json'), JSON.stringify(input));
    const planHash = buildPlan(pack.manifest, input).planHash;
    const root = tempDir('haive-bench-root-');
    const store = new FakeStore();
    class AnswerPort extends FakePort {
      override async execute() {
        return { ...okEvidence(), answer: Buffer.from(answer) };
      }
    }
    const deps: BenchDeps = { openStore: async () => store.handle(), port: new AnswerPort() };
    const run = await bench(
      [
        'run',
        ...legacyRuntimeArgs(dir),
        '--pack',
        path.join(dir, 'pack'),
        '--input',
        path.join(dir, 'input.json'),
        '--approved-plan-hash',
        planHash,
        '--account-ref',
        ACCOUNT,
        '--artifact-root',
        root,
      ],
      deps,
    );
    const runId = run.lines[1]!.runId as string;
    return { deps, root, runId };
  }
  async function bench(argv: string[], deps: BenchDeps) {
    const out: string[] = [];
    const code = await runBenchCommand(argv, {
      ...deps,
      stdout: (l) => out.push(l),
      stderr: () => {},
    });
    return { code, lines: out.map((l) => JSON.parse(l) as Record<string, unknown>) };
  }
  const replayArgs = (w: { root: string; runId: string }) => [
    'replay',
    '--run',
    w.runId,
    '--grader-version',
    'g1',
    '--artifact-root',
    w.root,
  ];

  it('grades through loadReplay and keeps the old refusal without it', async () => {
    const w = await world(fence(triageObj));
    const seen: unknown[] = [];
    const grade = (input: { output: unknown }) => {
      seen.push(input.output);
      return {
        grade: {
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
        },
        identity: sha256('id'),
      };
    };
    const without = await bench(replayArgs(w), w.deps);
    expect(without.lines).toEqual([{ result: 'refused', code: 'parser_unavailable' }]);
    const loadReplay = vi.fn(async () => nativeReplayDeps());
    const withNative = await bench(replayArgs(w), {
      ...w.deps,
      loadReplay,
      replay: { grade: grade as never },
    });
    expect(withNative.code).toBe(0);
    expect(withNative.lines[0]).toMatchObject({ result: 'replayed' });
    expect(loadReplay).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([triageObj]);
  });

  it('lets deps.replay override what loadReplay supplies', async () => {
    const w = await world(fence(triageObj));
    const r = await bench(replayArgs(w), {
      ...w.deps,
      loadReplay: async () => nativeReplayDeps(),
      replay: {
        parseAnswer: () => {
          throw new Error('override reached');
        },
      },
    });
    expect(r.code).not.toBe(0);
  });
});

describe('production wiring', () => {
  it('exposes loadReplay that resolves the native deps', async () => {
    const deps = productionBenchDeps();
    expect(typeof deps.loadReplay).toBe('function');
    const loaded = await deps.loadReplay!();
    expect(loaded.parseAnswer).toBe(parseNativeAnswer);
    expect(loaded.builds?.parser).toBe(NATIVE_PARSER_BUILD);
  });

  it('keeps bench-runtime.ts free of static value imports and the native file out of the entry graph', () => {
    const dir = path.resolve(import.meta.dirname, '../src/benchmark');
    const text = readFileSync(path.join(dir, 'bench-runtime.ts'), 'utf8');
    const sf = ts.createSourceFile('bench-runtime.ts', text, ts.ScriptTarget.ES2024, true);
    const staticValue: string[] = [];
    const dynamic: string[] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isImportDeclaration(n) &&
        ts.isStringLiteral(n.moduleSpecifier) &&
        !n.importClause?.isTypeOnly
      )
        staticValue.push(n.moduleSpecifier.text);
      if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(n.arguments[0]!)
      )
        dynamic.push(n.arguments[0].text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(staticValue).toEqual([]);
    expect(dynamic).toContain('./native-replay.js');
    expect(dynamic.find((s) => s === './native-replay.js')).not.toMatch(
      /exec-core|invocation-kernel|cli-adapters|credential-broker|\/sandbox\/|\/queues\/|dispatcher|step-engine|^postgres$|^ioredis$/,
    );
  });

  it('adds no regex JSON repair to the native file', () => {
    const text = readFileSync(
      path.resolve(import.meta.dirname, '../src/benchmark/native-replay.ts'),
      'utf8',
    );
    expect(text).not.toMatch(/\.replace\(|\/\\\{|jsonrepair/);
  });
});
