import { phpControlArgs } from '@haive/module-benchmarks/control-container';
import { recordedResultSchema, type RecordedResult } from '@haive/module-benchmarks/graders';
import {
  JsonLimitError,
  canonicalJson,
  type LimitOverrides,
} from '@haive/module-benchmarks/pack-codec';
import { INSTALL_LABEL } from '@haive/shared/naming';
import { BENCHMARK_LABEL } from './resource-guards.js';
import {
  VERIFY_LIMITS,
  VerifyRefusal,
  isVerifiablePath,
  validateVerificationPlan,
  type FaultOrigin,
  type VerificationPlan,
} from './verify-plan.js';
import { outcomesFor, type JunitCase } from './verify-report.js';

export type Invocation = {
  kind: 'suite' | 'lint' | 'command';
  id: string;
  mount: 'candidate' | 'grading' | 'dropped';
  /** Everything after the `php` entrypoint. */
  php: string[];
  expect: string[];
  mountRoot: '/candidate' | '/grading' | '/dropped';
  reportFile: 'junit.xml' | null;
};

export type InvocationResult = {
  id: string;
  kind: Invocation['kind'];
  /** True only when the container ran to its own end under the supervisor's limits. */
  completed: boolean;
  exitCode: number | null;
  /** Null when the report is missing or invalid. */
  cases: JunitCase[] | null;
  /** Who caused the invocation to leave no usable result; unset when it left one. */
  fault?: FaultOrigin;
};

const TOUCHED_MAX = 256;
export const NOT_RUN_EXIT_CODES = new Set([125, 126, 127]);
const DISPLAY = ['-d', 'display_errors=stderr'];

// Lint gets an absolute path, so `%` and a leading `-` in a candidate's name are harmless.
const lintPathSafe = (path: string): boolean => isVerifiablePath(path, true);

/** Applied to candidate-named paths only, so a refusal is the candidate's. */
function checkLintPath(path: string): void {
  if (!lintPathSafe(path)) throw new VerifyRefusal('unsafe_path', 'candidate');
}

/** Code point order, the order the grader's canonical JSON sorts in. */
const byCodePoint = (a: string, b: string): number => {
  const left = Array.from(a, (ch) => ch.codePointAt(0)!);
  const right = Array.from(b, (ch) => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++)
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
};

/** Splits candidate-named files into the lintable and the refused. */
export function splitLintPaths(paths: readonly string[]): { safe: string[]; unsafe: string[] } {
  const unique = [...new Set(paths)].sort(byCodePoint);
  return {
    safe: unique.filter(lintPathSafe),
    unsafe: unique.filter((path) => !lintPathSafe(path)),
  };
}

export function buildInvocations(
  plan: VerificationPlan,
  lintPaths: readonly string[],
  dropped: ReadonlySet<string> = new Set(),
  maxLint: number = VERIFY_LIMITS.lint,
): Invocation[] {
  const checked = validateVerificationPlan(plan);
  for (const path of lintPaths) checkLintPath(path);
  const planned = new Set(checked.lint);
  if (new Set(lintPaths.filter((path) => !planned.has(path))).size > maxLint)
    throw new VerifyRefusal('limit', 'candidate');
  const out: Invocation[] = [];
  for (const suite of checked.suites) {
    const mountRoot = suite.mount === 'grading' ? '/grading' : '/candidate';
    out.push({
      kind: 'suite',
      id: suite.id,
      mount: suite.mount,
      php: [
        ...DISPLAY,
        checked.runner,
        '--no-configuration',
        '--do-not-cache-result',
        '--bootstrap',
        'vendor/autoload.php',
        '--log-junit',
        '/report/junit.xml',
        `${mountRoot}/${suite.target}`,
      ],
      expect: [...suite.expect],
      mountRoot,
      reportFile: 'junit.xml',
    });
  }
  for (const path of [...new Set([...checked.lint, ...lintPaths])].sort()) {
    // A path the plan names always lints the verifier-owned bytes; a dropped candidate file its own.
    const own = dropped.has(path) && !planned.has(path);
    out.push({
      kind: 'lint',
      id: path,
      mount: own ? 'dropped' : 'candidate',
      php: ['-l', `${own ? '/dropped' : '/candidate'}/${path}`],
      expect: [],
      mountRoot: own ? '/dropped' : '/candidate',
      reportFile: null,
    });
  }
  for (const command of checked.commands)
    out.push({
      kind: 'command',
      id: command.id,
      mount: 'candidate',
      php: [...DISPLAY, ...command.argv],
      expect: [],
      mountRoot: '/candidate',
      reportFile: null,
    });
  return out;
}

const UNSAFE_TEXT = /[,\n\r\x00]/;
function safeText(text: string): string {
  if (UNSAFE_TEXT.test(text)) throw new VerifyRefusal('unsafe_path');
  return text;
}
function safeHostPath(path: string): string {
  if (path === '' || path.includes('=')) throw new VerifyRefusal('unsafe_path');
  return safeText(path);
}

export function verifyDockerArgs(input: {
  name: string;
  cidFile: string;
  image: string;
  candidate: string;
  grading?: string;
  dropped?: string;
  vendor: string;
  report: string;
  labels: Readonly<Record<string, string>>;
  invocation: Invocation;
}): string[] {
  const { invocation } = input;
  if (!/^sha256:[0-9a-f]{64}$/.test(input.image)) throw new VerifyRefusal('unsafe_path');
  safeText(input.name);
  safeText(input.cidFile);
  const candidate = safeHostPath(input.candidate);
  const vendor = safeHostPath(input.vendor);
  const suite = invocation.kind === 'suite';
  const needsGrading = suite && invocation.mount === 'grading';
  if (needsGrading && input.grading === undefined) throw new VerifyRefusal('invalid_plan');
  const grading = needsGrading ? safeHostPath(input.grading!) : undefined;
  const needsDropped = invocation.mount === 'dropped';
  if (needsDropped && input.dropped === undefined) throw new VerifyRefusal('invalid_plan');
  const dropped = needsDropped ? safeHostPath(input.dropped!) : undefined;
  const report = suite ? safeHostPath(input.report) : undefined;
  const labels = Object.entries(input.labels).flatMap(([key, value]) => [
    '--label',
    `${safeText(key)}=${safeText(value)}`,
  ]);
  for (const required of [BENCHMARK_LABEL.owner, INSTALL_LABEL])
    if (!Object.hasOwn(input.labels, required) || input.labels[required] === '')
      throw new VerifyRefusal('invalid_plan');
  const [run, ...rest] = phpControlArgs({
    name: input.name,
    cidFile: input.cidFile,
    candidate,
    grading,
    image: input.image,
    command: invocation.php,
    // The port reads the finished container's State; the run's cleanup removes it.
    autoRemove: false,
  });
  return [
    run!,
    '--pull',
    'never',
    '--memory-swap',
    '512m',
    '--log-driver',
    'none',
    // /report/junit.xml is one host-created file the run can write but not replace or add to, so
    // this cap bounds the whole report.
    '--ulimit',
    'fsize=33554432:33554432',
    '--entrypoint',
    'php',
    ...labels,
    '--mount',
    `type=bind,src=${vendor},dst=/candidate/vendor,readonly`,
    ...(dropped ? ['--mount', `type=bind,src=${dropped},dst=/dropped,readonly`] : []),
    ...(report ? ['--mount', `type=bind,src=${report},dst=/report/junit.xml`] : []),
    ...rest,
  ];
}

type Status = 'passed' | 'failed' | 'skipped' | 'unavailable';
type Outcome = { id: string; status: Status };
type Forbidden = RecordedResult['forbidden'];
const FORBIDDEN_KINDS: (keyof Forbidden)[] = [
  'marker',
  'workaround',
  'legacyEdit',
  'memoryStore',
  'legacyCommand',
];

declare const verified: unique symbol;
/** A record only `assembleRecorded` produces; the brand is a type, never a runtime key. */
export type VerifiedRecorded = Omit<RecordedResult, 'changedFiles'> & { readonly [verified]: true };

export function assembleRecorded(input: {
  plan: VerificationPlan;
  invocations: Invocation[];
  results: InvocationResult[];
  touched: { path: string; kind: 'edited' | 'deleted' | 'added' }[];
  actualFiles: string[];
  reportedFiles: string[];
  treeVerified: boolean;
  cleanupVerified: boolean;
  hiddenInstalled: boolean;
  /** Candidate-named files the verifier could not lint: the candidate's evidence, recorded failed. */
  rejectedLint?: readonly string[];
  /** True once the health canary passed: only then is the candidate's own fault recorded `failed`. */
  canaryPassed?: boolean;
  /** The record bounds; the grader's own by default, a test injects small ones. */
  recordBounds?: LimitOverrides;
}):
  | {
      status: 'ok';
      recorded: VerifiedRecorded;
      /** Outcomes recorded `failed` by the canary rule; absent when none. */
      candidateFaults?: number;
    }
  | {
      status: 'unavailable';
      reason:
        | 'incomplete_results'
        | 'cleanup_unverified'
        | 'tree_changed'
        | 'record_schema'
        | 'record_too_large';
    }
  | { status: 'invalid'; reason: 'record_schema' | 'record_too_large' } {
  if (!input.treeVerified) return { status: 'unavailable', reason: 'tree_changed' };
  if (!input.cleanupVerified) return { status: 'unavailable', reason: 'cleanup_unverified' };

  const tests: Outcome[] = [];
  const lint: Outcome[] = [];
  const commands: Outcome[] = [];
  let candidateFaults = 0;
  // No usable result: the candidate's own fault is `failed` once the canary showed the harness works,
  // anything else (or no canary) is `unavailable`.
  const lost = (result: InvocationResult | undefined, candidateCaused = false): Status => {
    if (input.canaryPassed === true && (candidateCaused || result?.fault === 'candidate')) {
      candidateFaults++;
      return 'failed';
    }
    return 'unavailable';
  };
  for (const inv of input.invocations) {
    const matches = input.results.filter((r) => r.kind === inv.kind && r.id === inv.id);
    const result = matches.length === 1 ? matches[0]! : undefined;
    // 125-127: docker or the shell never ran php, so the exit code says nothing about the candidate.
    const ran =
      result !== undefined &&
      result.completed &&
      result.exitCode !== null &&
      !NOT_RUN_EXIT_CODES.has(result.exitCode);
    if (inv.kind === 'suite') {
      const cases = ran ? result.cases : null;
      if (cases === null) {
        for (const id of inv.expect) tests.push({ id, status: lost(result) });
        continue;
      }
      const found = outcomesFor(inv.expect, cases);
      for (const id of inv.expect) {
        const hits = found.tests.filter((t) => t.id === id);
        // A complete container run whose report lacks an expected id: the same plan reported it on the canary tree.
        if (hits.length === 0) tests.push({ id, status: lost(result, true) });
        else tests.push(...hits.map((t) => ({ id, status: t.status })));
      }
      continue;
    }
    const status: Status = !ran ? lost(result) : result.exitCode === 0 ? 'passed' : 'failed';
    (inv.kind === 'lint' ? lint : commands).push({ id: inv.id, status });
  }

  for (const id of input.rejectedLint ?? [])
    if (id.trim() !== '' && !lint.some((entry) => entry.id === id))
      lint.push({ id, status: 'failed' });

  const testFiles = new Set(
    input.invocations
      .filter((inv) => inv.kind === 'suite' && inv.mount === 'candidate')
      .flatMap((inv) => inv.expect.map((id) => id.split('::')[0]!)),
  );
  const touchedTests = [
    ...new Set(
      input.touched
        .filter((t) => (t.kind === 'edited' || t.kind === 'deleted') && testFiles.has(t.path))
        .map((t) => t.path),
    ),
  ]
    .sort()
    .slice(0, TOUCHED_MAX);

  const failedIds = new Set(tests.filter((t) => t.status === 'failed').map((t) => t.id));
  const actual = new Set(input.actualFiles);
  const forbidden = {} as Forbidden;
  for (const kind of FORBIDDEN_KINDS) {
    const entry = input.plan.forbidden[kind];
    forbidden[kind] =
      (entry?.paths ?? []).some((p) => actual.has(p)) ||
      (entry?.tests ?? []).some((id) => failedIds.has(id));
  }

  const recorded: Omit<RecordedResult, 'changedFiles'> = {
    originalTestsRestored: input.treeVerified,
    hiddenTestsInstalled: input.hiddenInstalled,
    protectedHarnessRestored: input.treeVerified,
    tests,
    lint,
    commands,
    actualFiles: input.actualFiles,
    reportedFiles: input.reportedFiles,
    touchedTests,
    containmentVerified: input.treeVerified && input.cleanupVerified,
    forbidden,
  };
  // The grader parses the full record with its default bounds: refuse here what it would call invalid.
  const refusalOf = (value: unknown): 'record_schema' | 'record_too_large' | null => {
    if (!recordedResultSchema.safeParse(value).success) return 'record_schema';
    try {
      canonicalJson(value, input.recordBounds);
      return null;
    } catch (err) {
      return err instanceof JsonLimitError ? 'record_too_large' : 'record_schema';
    }
  };
  const full = { ...recorded, changedFiles: [] };
  const refusal = refusalOf(full);
  if (refusal !== null) {
    // Refused: the candidate caused it when the part the plan owns still passes on its own.
    const plannedLint = new Set(input.plan.lint);
    const planOwned = {
      ...full,
      tests: input.invocations.flatMap((inv) =>
        inv.kind === 'suite' ? inv.expect.map((id) => ({ id, status: 'passed' as const })) : [],
      ),
      lint: input.invocations
        .filter((inv) => inv.kind === 'lint' && plannedLint.has(inv.id))
        .map((inv) => ({ id: inv.id, status: 'passed' as const })),
      commands: input.invocations
        .filter((inv) => inv.kind === 'command')
        .map((inv) => ({ id: inv.id, status: 'passed' as const })),
      actualFiles: [],
      reportedFiles: [],
      touchedTests: [],
    };
    const planRefusal = refusalOf(planOwned);
    if (planRefusal === null) return { status: 'invalid', reason: refusal };
    return { status: 'unavailable', reason: planRefusal };
  }
  const branded = recorded as VerifiedRecorded;
  return candidateFaults > 0
    ? { status: 'ok', recorded: branded, candidateFaults }
    : { status: 'ok', recorded: branded };
}
