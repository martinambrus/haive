import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EXECUTION_PATHS } from '@haive/shared/schemas';
import type { Pack, ObjectRef } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { BASE_CONTROL_KINDS, type ControlCorpus } from '@haive/module-benchmarks/judge';
import { sealManifest, validatePack } from '@haive/module-benchmarks/pack-codec';
import { getObject, putObject } from '../../src/benchmark/manifest-inputs.js';
import type { BenchDeps } from '../../src/benchmark/bench-commands.js';
import { fixture } from './benchmark-fixture.js';
import { AUTHOR, NOW, bench, marked, publishTo } from './benchmark-authoring-kit.js';

export const CAL_UNIT = 'triage-a';
export const FACT = 'fact-j';
export const CAL_USAGE =
  'usage: bench key-calibration --pack <abs dir> --corpus <abs file> --out <abs new dir> --author <id> [--judging-policy <abs file>]';
const route = EXECUTION_PATHS[0];
const roots: string[] = [];
export const cleanCalibration = async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
};

export function calCorpus(): ControlCorpus {
  return {
    schemaVersion: 1,
    version: marked('corpus-version'),
    units: {
      [CAL_UNIT]: {
        context: marked('context'),
        controls: BASE_CONTROL_KINDS.map((kind) => ({
          id: marked('control-id'),
          kind,
          version: marked('control-version'),
          answer: { recommended: route, rationale: marked('answer'), confidence: 'high' },
          expected: {
            [FACT]:
              kind === 'ideal' || kind === 'paraphrase'
                ? 'established'
                : kind === 'hedged'
                  ? 'unclear'
                  : 'not_established',
          },
        })),
      },
    },
  };
}

/** Reseal and prune synthetic objects, including manifest references outside key. */
export function reseal(pack: Pack): Pack {
  const manifest = sealManifest(pack.manifest);
  const refs = new Set<string>();
  const visit = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if ('sha256' in v && 'bytes' in v) refs.add((v as ObjectRef).sha256);
    else Object.values(v).forEach(visit);
  };
  visit(manifest);
  return validatePack({
    manifest,
    objects: new Map([...pack.objects].filter(([h]) => refs.has(h))),
  });
}

export function calPack(): Pack {
  const base = fixture();
  const objects = new Map(base.objects);
  const witness = marked('ideal-witness');
  const ideal = {
    recommended: route,
    rationale: `src/a.php Alpha Beta ${witness}`,
    confidence: 'high',
  };
  const hard = { ...ideal, rationale: 'Beta alone.' };
  const criteria = [
    {
      id: 'a',
      weight: 4,
      difficulty: 'hard',
      structural: { kind: 'anchors', paths: ['src/a.php'], identifiers: [] },
      penalty: false,
    },
    {
      id: 'b',
      weight: 3,
      difficulty: 'medium',
      structural: { kind: 'anchors', paths: [], identifiers: ['Alpha'] },
      penalty: false,
    },
    {
      id: 'c',
      weight: 2,
      difficulty: 'easy',
      structural: { kind: 'anchors', paths: [], identifiers: ['Beta'] },
      penalty: false,
    },
    { id: FACT, weight: 1, difficulty: 'easy', judged: { fact: marked('fact') }, penalty: false },
  ];
  const coverage = {
    ideal: {
      answer: ideal,
      result: null,
      expectedCovered: ['a', 'b', 'c', FACT],
      expectedScore: 100,
    },
    empty: { answer: null, result: null, expectedCovered: [], expectedScore: 0 },
    hardTrapMiss: {
      answer: hard,
      result: null,
      expectedCovered: ['c'],
      expectedScore: 20,
      omitted: ['a', 'b'],
    },
    weights: { a: 4, b: 3, c: 2, [FACT]: 1 },
    judgeEvidence: { [FACT]: [{ field: '$.rationale', text: witness }] },
  };
  const tests = {
    public: { note: marked('public') },
    hidden: {},
    controls: { coverage: { [CAL_UNIT]: coverage }, note: marked('other-control') },
  };
  return reseal({
    objects,
    manifest: {
      ...base.manifest,
      generator: { kind: 'model', family: 'openai', model: 'synthetic-author' },
      key: {
        facts: putObject(objects, { note: marked('facts') }),
        tests: putObject(objects, tests),
        ideals: putObject(objects, { [CAL_UNIT]: ideal }),
        rubric: putObject(objects, {
          grading: {
            version: GRADER_VERSION,
            allowedExtras: 'weight 0; no credit and no penalty',
            evidenceRule:
              'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
            units: { [CAL_UNIT]: { kind: 'triage', route, criteria } },
          },
        }),
        correctionLog: putObject(objects, [
          {
            date: '2026-01-02',
            reason: marked('prior-correction'),
            previousKeyHash: 'a'.repeat(64),
          },
        ]),
      },
    } as Pack['manifest'],
  });
}

export function changeTests(pack: Pack, edit: (tests: Record<string, any>) => void): Pack {
  const objects = new Map(pack.objects);
  const tests = getObject(objects, pack.manifest.key.tests) as Record<string, any>;
  edit(tests);
  return reseal({
    objects,
    manifest: { ...pack.manifest, key: { ...pack.manifest.key, tests: putObject(objects, tests) } },
  });
}

export async function calWorkspace(
  options: { pack?: Pack; corpus?: unknown; raw?: string | null } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'bench-kc-'));
  roots.push(root);
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const pack = options.pack ?? calPack();
  const packDir = await publishTo(path.join(root, 'pack'), pack);
  const corpus = options.corpus ?? calCorpus();
  const corpusFile = path.join(root, 'corpus.json');
  if (options.raw !== null) await writeFile(corpusFile, options.raw ?? JSON.stringify(corpus));
  const out = path.join(root, 'out');
  const argv = [
    'key-calibration',
    '--pack',
    packDir,
    '--corpus',
    corpusFile,
    '--out',
    out,
    '--author',
    AUTHOR,
  ];
  const deps: BenchDeps = { now: () => NOW, authoring: { repoRoot: repo } };
  return {
    root,
    repo,
    pack,
    packDir,
    corpus,
    corpusFile,
    out,
    argv,
    deps,
    run: () => bench(argv, deps),
  };
}
export type CalWorkspace = Awaited<ReturnType<typeof calWorkspace>>;

/** Ready implementation rubric with genuinely authored synthetic verifier evidence in its coverage. */
export function implementationCalPack() {
  const base = calPack();
  const objects = new Map(base.objects);
  const witness = marked('implementation-witness');
  const answer = { mutations: { 'src/a.php': witness } };
  const recorded = (passed: boolean) => ({
    originalTestsRestored: true,
    hiddenTestsInstalled: true,
    protectedHarnessRestored: true,
    tests: ['hidden/primary', 'hidden/secondary'].map((id) => ({
      id,
      status: passed ? 'passed' : 'failed',
    })),
    lint: [],
    commands: [],
    changedFiles: [{ path: 'src/a.php', text: passed ? witness : 'Unrelated.' }],
    actualFiles: ['src/a.php'],
    reportedFiles: ['src/a.php'],
    touchedTests: [],
    containmentVerified: true,
    forbidden: {
      marker: false,
      workaround: false,
      legacyEdit: false,
      memoryStore: false,
      legacyCommand: false,
    },
  });
  const rubric = getObject(objects, base.manifest.key.rubric) as Record<string, any>;
  const unit = rubric.grading.units[CAL_UNIT];
  unit.kind = 'implementation';
  delete unit.route;
  unit.primaryTests = ['hidden/primary'];
  unit.requiredTests = ['hidden/primary', 'hidden/secondary'];
  unit.lintPaths = [];
  unit.criteria[0].structural = { kind: 'tests', tests: ['hidden/primary'], commands: [] };
  unit.criteria[1].structural = { kind: 'tests', tests: ['hidden/secondary'], commands: [] };
  unit.criteria[2].structural = { kind: 'containment' };
  const tests = getObject(objects, base.manifest.key.tests) as Record<string, any>;
  const coverage = tests.controls.coverage[CAL_UNIT];
  coverage.ideal.answer = answer;
  coverage.ideal.result = recorded(true);
  coverage.hardTrapMiss.answer = { mutations: { 'src/a.php': 'Unrelated.' } };
  coverage.hardTrapMiss.result = recorded(false);
  coverage.judgeEvidence = { [FACT]: [{ field: '$trusted.changedFiles[0].text', text: witness }] };
  const pack = reseal({
    objects,
    manifest: {
      ...base.manifest,
      key: {
        ...base.manifest.key,
        tests: putObject(objects, tests),
        rubric: putObject(objects, rubric),
        ideals: putObject(objects, { [CAL_UNIT]: answer }),
      },
    },
  });
  return { pack, answer, recorded: recorded(true) };
}

/** A ready synthetic key for every fixture, so the real reader's exact unit-set gate holds. */
export function withCalibrationGradingKey(base: Pack): Pack {
  const ready = calPack();
  const objects = new Map([...base.objects, ...ready.objects]);
  const rubric = getObject(objects, ready.manifest.key.rubric) as Record<string, any>;
  const tests = getObject(objects, ready.manifest.key.tests) as Record<string, any>;
  const ideals = getObject(objects, ready.manifest.key.ideals) as Record<string, unknown>;
  const units = base.manifest.inputs.fixtures.map((f) => f.unitId);
  rubric.grading.units = Object.fromEntries(
    units.map((id) => [id, rubric.grading.units[CAL_UNIT]]),
  );
  tests.controls.coverage = Object.fromEntries(
    units.map((id) => [id, tests.controls.coverage[CAL_UNIT]]),
  );
  return reseal({
    objects,
    manifest: {
      ...base.manifest,
      key: {
        ...ready.manifest.key,
        facts: base.manifest.key.facts,
        tests: putObject(objects, tests),
        rubric: putObject(objects, rubric),
        ideals: putObject(objects, Object.fromEntries(units.map((id) => [id, ideals[CAL_UNIT]]))),
      },
    },
  });
}
