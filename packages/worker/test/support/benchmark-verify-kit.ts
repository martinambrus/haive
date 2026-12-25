import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import {
  GRADER_VERSION,
  gradeImplementation,
  gradingRubricSchema,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { snapshotTree } from '../../src/benchmark/mutation.js';
import {
  materializeVerification,
  type Materialized,
} from '../../src/benchmark/protected-materialize.js';
import { runProtectedVerification } from '../../src/benchmark/protected-verify.js';
import {
  BENCHMARK_LABEL,
  ResourceJournal,
  resolveIdentity,
  type DockerPort,
} from '../../src/benchmark/resource-owner.js';
import {
  validateVerificationPlan,
  type VerificationPlan,
} from '../../src/benchmark/verify-plan.js';

export const made: string[] = [];
export const live: Materialized[] = [];
/** Register with `afterEach(cleanupAll)` in the test file. */
export const cleanupAll = async (): Promise<void> => {
  for (const item of live.splice(0)) await item.release().catch(() => undefined);
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
};
export const tmp = async (label: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `bench-pv-${label}-`));
  made.push(dir);
  return dir;
};
export const php = (body: string) => `<?php\n// ${body}\n`;
export const hex = (n: number) => randomBytes(n).toString('hex');

export const FOO = php('original foo test');
export const BAR = php('original bar test');
export const BOOT = php('original bootstrap');
export const HIDDEN = php(`hidden ${hex(6)}`);

export const ID_A = 'tests/FooTest.php::testA';
export const ID_B = 'tests/BarTest.php::testB';
export const ID_H = 'hidden/BarTest.php::testH';

export type Case = { file: string; name: string; status?: 'passed' | 'failed' | 'skipped' };
export const junit = (root: string, cases: Case[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="s">${cases
    .map((c) => {
      const body =
        c.status === 'failed'
          ? '<failure type="x">no</failure>'
          : c.status === 'skipped'
            ? '<skipped/>'
            : '';
      return `<testcase name="${c.name}" file="${root}/${c.file}">${body}</testcase>`;
    })
    .join('')}</testsuite></testsuites>`;
export const PUBLIC: Case[] = [
  { file: 'tests/FooTest.php', name: 'testA' },
  { file: 'tests/BarTest.php', name: 'testB' },
];
export const HIDDEN_CASES: Case[] = [{ file: 'hidden/BarTest.php', name: 'testH' }];

export type Behavior = {
  exit?: number;
  timedOut?: boolean;
  /** A null exit code without a timeout, as a killed command returns. */
  nullExit?: boolean;
  /** Passed through to the port result as given, so a test can hand over a non-boolean. */
  started?: unknown;
  outputLimited?: unknown;
  /** The daemon created the container and never started it. */
  neverStarted?: boolean;
  hang?: boolean;
  throws?: boolean;
  garbage?: boolean;
  stdout?: string;
  /** null leaves the host-created report file empty; a string is its content; a function gets its host path. */
  report?: string | null | ((file: string) => Promise<void>);
  onStart?: () => void | Promise<void>;
  mutate?: () => Promise<void>;
  /** Writes no cidfile: the daemon created the container but the client never recorded it. */
  noCid?: boolean;
  /** Runs before the container exists, e.g. to abort while the daemon is still creating it. */
  beforeCreate?: () => void | Promise<void>;
};
interface Box {
  id: string;
  name: string;
  labels: Record<string, string>;
  release?: () => void;
  /** The daemon's State, set once the run has returned. */
  state?: { Status: string; Running: boolean; ExitCode: number; StartedAt: string };
}

/**
 * `script` is indexed by the runs of the CANDIDATE lane; `canary` by the runs of the reference
 * lane. A run is a reference run when it mounts the scratch root `refRoot` names, so a script
 * keyed to the canary is simply never used by an implementation that ignores `reference`.
 */
export class FakeDocker {
  calls: string[][] = [];
  table = new Map<string, Box>();
  runs = 0;
  script: Behavior[] = [];
  canary: Behavior[] = [];
  refRoot: string | undefined;
  lanes: ('canary' | 'candidate')[] = [];
  /** The options each `docker run` was given, in run order. */
  runOptions: ({ timeoutMs?: number } | undefined)[] = [];
  failListing = false;
  throwAll = false;
  settled: number[] = [];
  ordering: string[] = [];
  rms = 0;
  onRm?: (count: number) => void;
  private laneRuns = { canary: 0, candidate: 0 };
  port: DockerPort = async (args, options) => {
    this.calls.push([...args]);
    const out = (stdout = '', exitCode = 0) => ({ exitCode, stdout, stderr: '', timedOut: false });
    if (this.throwAll) throw new Error('docker unreachable');
    if (args[0] === 'rm') {
      const box = [...this.table.values()].find((b) => b.id === args.at(-1));
      this.ordering.push(`rm:${args.at(-1)}`);
      this.onRm?.(++this.rms);
      this.table.delete(box?.name ?? '');
      box?.release?.();
      return out();
    }
    if (args[0] === 'ps') {
      if (this.failListing) return out('', 1);
      const f = args[args.indexOf('--filter') + 1]!;
      const rows = [...this.table.values()].filter((b) =>
        f.startsWith('name=^/') ? `name=^/${b.name}$` === f : `id=${b.id}` === f,
      );
      return out(
        rows
          .map((b) =>
            [
              b.id,
              b.name,
              b.labels[INSTALL_LABEL],
              b.labels[BENCHMARK_LABEL.owner],
              b.labels[BENCHMARK_LABEL.experiment],
              b.labels[BENCHMARK_LABEL.observation],
            ].join('\t'),
          )
          .join('\n'),
      );
    }
    if (args[0] === 'inspect') {
      const state = this.table.get(args.at(-1)!)?.state;
      return state === undefined ? out('', 1) : out(`${JSON.stringify(state)}\n`);
    }
    if (args[0] !== 'run') return out();
    const index = this.runs++;
    this.ordering.push(`run:${index}`);
    const lane =
      this.refRoot !== undefined && args.some((a) => a.includes(`src=${this.refRoot}/`))
        ? 'canary'
        : 'candidate';
    this.lanes.push(lane);
    this.runOptions.push(options as { timeoutMs?: number } | undefined);
    const behavior = (lane === 'canary' ? this.canary : this.script)[this.laneRuns[lane]++] ?? {};
    if (behavior.throws) throw new Error('spawn failed');
    if (behavior.garbage) return undefined as never;
    const mount = (dst: string) => {
      const spec = args.find((a, i) => args[i - 1] === '--mount' && a.includes(`dst=${dst}`));
      return spec?.match(/src=([^,]+)/)?.[1];
    };
    const labels: Record<string, string> = {};
    args.forEach((a, i) => {
      if (args[i - 1] === '--label')
        labels[a.slice(0, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
    });
    const cidfile = args[args.indexOf('--cidfile') + 1]!;
    await behavior.beforeCreate?.();
    if (
      await stat(cidfile).then(
        () => true,
        () => false,
      )
    )
      return out('', 125);
    const box: Box = { id: hex(32), name: args[args.indexOf('--name') + 1]!, labels };
    this.table.set(box.name, box);
    if (!behavior.noCid) await writeFile(cidfile, `${box.id}\n`);
    const reportFile = mount('/report/junit.xml');
    const hidden = mount('/grading') !== undefined;
    if (reportFile && behavior.report !== null) {
      if (typeof behavior.report === 'function') await behavior.report(reportFile);
      else
        await writeFile(
          reportFile,
          behavior.report ??
            junit(hidden ? '/grading' : '/candidate', hidden ? HIDDEN_CASES : PUBLIC),
        );
    }
    await behavior.mutate?.();
    await behavior.onStart?.();
    if (behavior.hang) {
      await new Promise<void>((resolve) => (box.release = resolve));
      this.settled.push(index);
      return { exitCode: 137, stdout: '', stderr: '', timedOut: false };
    }
    this.settled.push(index);
    const unfinished = behavior.timedOut === true || behavior.nullExit === true;
    box.state = {
      Status: behavior.neverStarted ? 'created' : unfinished ? 'running' : 'exited',
      Running: unfinished,
      ExitCode: behavior.exit ?? 0,
      StartedAt: behavior.neverStarted ? '0001-01-01T00:00:00Z' : '2026-12-25T10:00:00.123456789Z',
    };
    if (args.includes('--rm')) this.table.delete(box.name);
    return {
      exitCode: behavior.timedOut || behavior.nullExit ? null : (behavior.exit ?? 0),
      stdout: behavior.stdout ?? '',
      stderr: '',
      timedOut: behavior.timedOut ?? false,
      ...(behavior.started === undefined ? {} : { started: behavior.started as boolean }),
      ...(behavior.outputLimited === undefined
        ? {}
        : { outputLimited: behavior.outputLimited as boolean }),
    };
  };
}

export const BASE_CANDIDATE: Record<string, string> = {
  'composer.json': '{}\n',
  'src/App.php': php('app'),
  'tests/FooTest.php': FOO,
  'tests/BarTest.php': BAR,
  'tests/bootstrap.php': BOOT,
};
export let templates: { candidate: string; vendor: string };
let shared: (Prepared & { source: Materialized; reference: Materialized }) | undefined;
/** Call once at the top level of the test file: builds the template trees once. */
export function useTemplates(): void {
  beforeAll(async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'bench-pv-tpl-'));
    templates = { candidate: path.join(root, 'cand'), vendor: path.join(root, 'vend') };
    for (const [rel, text] of Object.entries(BASE_CANDIDATE)) {
      await mkdir(path.dirname(path.join(templates.candidate, rel)), { recursive: true });
      await writeFile(path.join(templates.candidate, rel), text);
    }
    await mkdir(path.join(templates.vendor, 'phpunit'), { recursive: true });
    await writeFile(path.join(templates.vendor, 'autoload.php'), php('autoload'));
    // One materialization of the default candidate and one of the reference, copied per test: a
    // Materialized is single use, and writing one costs far more than copying its scratch root.
    const scratch = path.join(root, 'scratch');
    await mkdir(scratch);
    const plan = await planFor(templates.vendor, {});
    const base = { vendor: templates.vendor, plan, scratch };
    shared = {
      ...base,
      candidate: templates.candidate,
      source: await materialize({ ...base, candidate: templates.candidate }),
      reference: await materialize({ ...base, candidate: templates.candidate }),
    };
  });
  afterAll(async () => {
    await rm(path.dirname(templates.candidate), { recursive: true, force: true });
  });
}

export type MatLimits = Parameters<typeof materializeVerification>[0]['limits'];
export type MatPorts = Parameters<typeof materializeVerification>[0]['ports'];

export interface Prepared {
  candidate: string;
  vendor: string;
  scratch: string;
  plan: VerificationPlan;
}
export interface Fixture extends Prepared {
  mat: Materialized;
  /** A fresh materialization of the reference tree (the canary), when `addReference` ran. */
  reference?: Materialized;
  fake: FakeDocker;
  journal: ResourceJournal;
}

/** The trees and the plan, not yet materialized: for a defect planted before materialization. */
export async function prepare(
  candidateFiles: Record<string, string | null> = {},
  patch: Partial<Record<string, unknown>> = {},
): Promise<Prepared> {
  const candidate = await tmp('cand');
  const vendor = await tmp('vend');
  const scratch = await tmp('scratch');
  await cp(templates.candidate, candidate, { recursive: true });
  await cp(templates.vendor, vendor, { recursive: true });
  for (const [rel, text] of Object.entries(candidateFiles)) {
    const abs = path.join(candidate, rel);
    if (text === null) {
      await rm(abs, { force: true });
      continue;
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const plan = await planFor(vendor, patch);
  return { candidate, vendor, scratch, plan };
}

async function planFor(
  vendor: string,
  patch: Partial<Record<string, unknown>>,
): Promise<VerificationPlan> {
  const tree = await snapshotTree(vendor);
  return validateVerificationPlan({
    schemaVersion: 1,
    image: `sha256:${hex(32)}`,
    restore: {
      'tests/FooTest.php': FOO,
      'tests/BarTest.php': BAR,
      'tests/bootstrap.php': BOOT,
    },
    protectedDirs: ['tests'],
    hidden: { 'hidden/BarTest.php': HIDDEN },
    vendor: { path: 'vendor', treeSha256: tree.hash },
    runner: 'vendor/phpunit/phpunit/phpunit',
    lint: [],
    suites: [
      { id: 'public', mount: 'candidate', target: 'tests', expect: [ID_A, ID_B] },
      { id: 'hidden', mount: 'grading', target: 'hidden', expect: [ID_H] },
    ],
    commands: [],
    forbidden: {},
    ...patch,
  });
}

export const materialize = (
  p: Prepared,
  limits?: MatLimits,
  ports?: MatPorts,
  anchor: string = p.candidate,
) =>
  materializeVerification({
    candidateAnchor: anchor,
    vendorAnchor: p.vendor,
    plan: p.plan,
    scratchParent: p.scratch,
    limits,
    ports,
  });

/** A private copy of a materialization's scratch root, usable as a fresh single-use one. */
async function cloneMaterialized(source: Materialized): Promise<Materialized> {
  const root = await tmp('clone');
  await cp(source.root, root, { recursive: true });
  await chmod(root, 0o700);
  const at = (dir: string) => path.join(root, path.relative(source.root, dir));
  for (const dir of [source.candidate, source.grading, source.dropped]) await chmod(at(dir), 0o755);
  await chmod(at(source.report), 0o777);
  let released = false;
  return {
    ...source,
    root,
    candidate: at(source.candidate),
    grading: at(source.grading),
    report: at(source.report),
    dropped: at(source.dropped),
    release: async () => {
      if (released) return;
      await rm(root, { recursive: true, force: true });
      released = true;
    },
  };
}

export async function setup(
  candidateFiles: Record<string, string | null> = {},
  patch: Partial<Record<string, unknown>> = {},
  matLimits?: MatLimits,
): Promise<Fixture> {
  const fast =
    shared !== undefined &&
    Object.keys(candidateFiles).length === 0 &&
    Object.keys(patch).length === 0 &&
    matLimits === undefined;
  const p: Prepared = fast ? shared! : await prepare(candidateFiles, patch);
  const mat = fast ? await cloneMaterialized(shared!.source) : await materialize(p, matLimits);
  live.push(mat);
  const identity = resolveIdentity(
    { owner: 's3f-test', experiment: randomUUID(), observation: randomUUID() },
    'live_a',
  );
  return { ...p, mat, fake: new FakeDocker(), journal: new ResourceJournal(identity) };
}

/**
 * The pack's reference tree: the template tree (plus `files`) materialized with the same plan and
 * vendor, in the same scratch parent. Its scratch root is the one the canary runs mount.
 */
export async function addReference(
  fx: Fixture,
  files: Record<string, string | null> = {},
  plan: VerificationPlan = fx.plan,
): Promise<Materialized> {
  if (
    shared !== undefined &&
    fx.plan === shared.plan &&
    plan === fx.plan &&
    Object.keys(files).length === 0
  ) {
    const copy = await cloneMaterialized(shared.reference);
    live.push(copy);
    fx.reference = copy;
    fx.fake.refRoot = copy.root;
    return copy;
  }
  const dir = await tmp('ref');
  await cp(templates.candidate, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    if (text === null) {
      await rm(abs, { force: true });
      continue;
    }
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const ref = await materialize({ ...fx, plan }, undefined, undefined, dir);
  live.push(ref);
  fx.reference = ref;
  fx.fake.refRoot = ref.root;
  return ref;
}

export const go = (
  fx: Fixture,
  extra: Partial<Parameters<typeof runProtectedVerification>[0]> = {},
) =>
  runProtectedVerification({
    materialized: fx.mat,
    vendorAnchor: fx.vendor,
    plan: fx.plan,
    actualFiles: ['src/App.php'],
    reportedFiles: ['src/App.php'],
    docker: fx.fake.port,
    journal: fx.journal,
    ...extra,
  });
/** `go` with the fixture's reference as the canary. */
export const goRef = (
  fx: Fixture,
  extra: Partial<Parameters<typeof runProtectedVerification>[0]> = {},
) => go(fx, { reference: fx.reference, ...extra });

export type Result = Awaited<ReturnType<typeof go>>;
export const statusOf = (r: Result, id: string) =>
  r.status === 'ok' ? r.recorded.tests.filter((t) => t.id === id).map((t) => t.status) : null;
export const lintOf = (r: Result, id: string) =>
  r.status === 'ok' ? r.recorded.lint.filter((l) => l.id === id).map((l) => l.status) : null;
export const verbs = (fx: Fixture) => fx.fake.calls.map((c) => c[0]);
export const runs = (fx: Fixture) => fx.fake.calls.filter((c) => c[0] === 'run');
/** The docker runs whose mounts live under this scratch root. */
export const runsUnder = (fx: Fixture, root: string) =>
  runs(fx).filter((c) => c.some((a) => a.includes(`src=${root}/`)));
export const canaryOf = (r: Result) => r.evidence.canary;
export const faultsOf = (r: Result): number => (r.status === 'ok' ? (r.candidateFaults ?? 0) : 0);

const noForbidden = {
  marker: false,
  workaround: false,
  legacyEdit: false,
  memoryStore: false,
  legacyCommand: false,
};
export const unitBase = {
  kind: 'implementation',
  requiredTests: [ID_A, ID_B, ID_H],
  primaryTests: [ID_H],
  lintExtensions: ['.php'],
};
const structural = [
  {
    id: 'c-tests',
    weight: 40,
    difficulty: 'hard',
    structural: { kind: 'tests', tests: [ID_H], commands: [] },
  },
  { id: 'c-files', weight: 30, difficulty: 'medium', structural: { kind: 'file-report' } },
  { id: 'c-contain', weight: 30, difficulty: 'easy', structural: { kind: 'containment' } },
];
const judgedCriterion = {
  id: 'c-judged',
  weight: 30,
  difficulty: 'medium',
  judged: { fact: 'The fix is in App.php' },
};
const rubric = gradingRubricSchema.parse({
  version: GRADER_VERSION,
  allowedExtras: 'weight 0; no credit and no penalty',
  evidenceRule:
    'Structural evidence is deterministic; factual meaning requires explicit judge verdicts',
  units: {
    scored: { ...unitBase, criteria: structural },
    judged: { ...unitBase, criteria: [...structural, judgedCriterion] },
    'impl-a': { ...unitBase, criteria: structural },
  },
});
/** A synthetic grading key, parsed through the real schema. */
export const GRADING_KEY = {
  ...rubric,
  controls: {},
  keyHash: 'a'.repeat(64),
  previousKeyHash: null,
} as unknown as GradingKey;
export const GRADE_OUTPUT = { summary: 'fixed', filesTouched: ['src/App.php'] };
export const gradeRecorded = (recorded: unknown, unit = 'scored') =>
  gradeImplementation(GRADING_KEY, unit, GRADE_OUTPUT, recorded);

/** What the supervisor records for a clean candidate run; a base for hand-built records. */
export const cleanRecorded = (over: Record<string, unknown> = {}) => ({
  originalTestsRestored: true,
  hiddenTestsInstalled: true,
  protectedHarnessRestored: true,
  tests: [
    { id: ID_A, status: 'passed' },
    { id: ID_B, status: 'passed' },
    { id: ID_H, status: 'passed' },
  ],
  lint: [{ id: 'src/App.php', status: 'passed' }],
  commands: [],
  actualFiles: ['src/App.php'],
  reportedFiles: ['src/App.php'],
  touchedTests: [],
  containmentVerified: true,
  forbidden: noForbidden,
  changedFiles: [],
  ...over,
});
